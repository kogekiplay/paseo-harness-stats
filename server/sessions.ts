import type { BigIntStats } from "node:fs";
import { open, readdir, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import * as zlib from "node:zlib";
import { emptyStats, type Stats } from "../shared/stats";
import { AntigravityReader } from "./antigravity";
import { SessionFold } from "./fold";

interface CachedSession {
  fold: SessionFold;
  offset: number;
  tailChunks: string[];
  decoder: StringDecoder;
  signature: BigIntStats | null;
  boundary: Buffer;
  busy: Promise<boolean> | null;
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function fileStat(path: string): Promise<BigIntStats | null> {
  try {
    const info = await stat(path, { bigint: true });
    return info.isFile() ? info : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Reads appended JSONL bytes and retains counters and the current unfinished line. */
export class SessionReader {
  private cache = new Map<string, CachedSession>();
  private warnedPaths = new Set<string>();
  private codexPaths = new Map<string, { catalog: string[]; paths: string[] }>();
  private codexMisses = new Map<string, number>();
  private codexFiles: string[] = [];
  private indexAt = -Infinity;
  private indexing: Promise<void> | null = null;
  private antigravity: AntigravityReader;
  constructor(
    private roots = {
      codex: process.env.CODEX_HOME || join(homedir(), ".codex"),
      claude: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
    },
    antigravityRoot?: string,
  ) {
    this.antigravity = new AntigravityReader(antigravityRoot);
  }

  private async indexCodex() {
    if (this.indexing) return this.indexing;
    this.indexing = (async () => {
      const root = join(this.roots.codex, "sessions");
      try {
        const files = await readdir(root, { recursive: true });
        this.codexFiles = files.filter((file) => /^rollout-.*\.jsonl(?:\.zst)?$/.test(basename(file)))
          .map((file) => join(root, file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        this.codexFiles = [];
      }
      this.indexAt = Date.now();
    })();
    try {
      await this.indexing;
    } finally {
      this.indexing = null;
    }
  }

  private async locateCodex(sessionId: string) {
    if (this.indexing) await this.indexing;
    const match = new RegExp(`^rollout-.*-${sessionId}(?:_[a-zA-Z0-9_-]+)?\\.jsonl(?:\\.zst)?$`, "i");
    const cached = this.codexPaths.get(sessionId);
    let catalog = this.codexFiles;
    let paths = cached?.catalog === catalog
      ? cached.paths
      : catalog.filter((file) => match.test(basename(file)));
    if (Date.now() - this.indexAt >= 15_000 ||
        (paths.length === 0 && Date.now() - (this.codexMisses.get(sessionId) ?? -Infinity) >= 1000)) {
      await this.indexCodex();
      catalog = this.codexFiles;
      paths = catalog.filter((file) => match.test(basename(file)));
    }
    const newest = async (paths: string[]) => {
      const candidates = await Promise.all(paths.map(async (path) => ({ path, info: await fileStat(path) })));
      const live = candidates.filter(({ info }) => info !== null);
      live.sort((a, b) => {
        if (a.info!.mtimeNs !== b.info!.mtimeNs) return a.info!.mtimeNs > b.info!.mtimeNs ? -1 : 1;
        return Number(a.path.endsWith(".zst")) - Number(b.path.endsWith(".zst")) || b.path.localeCompare(a.path);
      });
      return { best: live[0]?.path ?? null, paths: live.map(({ path }) => path) };
    };
    let result = await newest(paths);
    if (result.paths.length < paths.length) {
      this.codexPaths.delete(sessionId);
      await this.indexCodex();
      catalog = this.codexFiles;
      paths = catalog.filter((file) => match.test(basename(file)));
      result = await newest(paths);
    }
    if (result.best) {
      this.codexPaths.set(sessionId, { catalog, paths: result.paths });
      this.codexMisses.delete(sessionId);
      return result.best;
    }
    this.codexPaths.delete(sessionId);
    if (!this.codexMisses.has(sessionId) || Date.now() - this.codexMisses.get(sessionId)! >= 1000) {
      this.codexMisses.delete(sessionId);
      this.codexMisses.set(sessionId, Date.now());
      if (this.codexMisses.size > 128) this.codexMisses.delete(this.codexMisses.keys().next().value!);
    }
    return null;
  }

  async locate(provider: "codex" | "claude", sessionId: string, cwd: string): Promise<string | null> {
    if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) return null;
    if (provider === "codex") return this.locateCodex(sessionId);
    const root = join(this.roots.claude, "projects");
    if (isAbsolute(cwd)) {
      const direct = join(root, cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`);
      if (await fileStat(direct)) return direct;
    }
    let projects: string[];
    try {
      projects = await readdir(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return null;
    }
    for (const project of projects) {
      const file = join(root, project, `${sessionId}.jsonl`);
      if (await fileStat(file)) return file;
    }
    return null;
  }

  private evict() {
    while (this.cache.size > 32) {
      const idle = [...this.cache].find(([, entry]) => !entry.busy);
      if (!idle) return;
      this.cache.delete(idle[0]);
    }
  }

  private consume(path: string, entry: CachedSession, buffer: Buffer) {
    const chunk = entry.decoder.write(buffer);
    let start = 0;
    for (let end = chunk.indexOf("\n"); end >= 0; end = chunk.indexOf("\n", start)) {
      const suffix = chunk.slice(start, end);
      let line = suffix;
      if (entry.tailChunks.length) {
        entry.tailChunks.push(suffix);
        line = entry.tailChunks.join("");
        entry.tailChunks = [];
      }
      start = end + 1;
      if (!line.trim()) continue;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        if (!this.warnedPaths.has(path)) {
          this.warnedPaths.add(path);
          console.warn("Skipping invalid JSON line in session log", path);
        }
        continue;
      }
      entry.fold.apply(row);
    }
    if (start < chunk.length) entry.tailChunks.push(chunk.slice(start));
  }

  private async *readChunks(fh: FileHandle, entry: CachedSession, size: number) {
    while (entry.offset < size) {
      const length = Math.min(64 * 1024, size - entry.offset);
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await fh.read(buffer, 0, length, entry.offset);
      entry.offset += bytesRead;
      if (bytesRead > 0) yield buffer.subarray(0, bytesRead);
      if (bytesRead < length) break;
    }
  }

  private async refresh(
    fh: FileHandle,
    info: BigIntStats,
    path: string,
    entry: CachedSession,
    provider: "codex" | "claude",
    compressed: boolean,
  ): Promise<boolean> {
    const reset = () => {
      entry.fold = new SessionFold(provider);
      entry.offset = 0;
      entry.signature = null;
      entry.tailChunks = [];
      entry.decoder = new StringDecoder("utf8");
      entry.boundary = Buffer.alloc(0);
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!info.isFile()) return false;
      if (entry.signature && sameFile(entry.signature, info)) return true;
      const size = Number(info.size);
      if (compressed || !entry.signature || entry.signature.dev !== info.dev ||
          entry.signature.ino !== info.ino || size <= entry.offset) reset();
      if (entry.boundary.length > 0) {
        const sample = Buffer.allocUnsafe(entry.boundary.length);
        const { bytesRead } = await fh.read(sample, 0, sample.length, entry.offset - sample.length);
        if (bytesRead !== sample.length || !sample.equals(entry.boundary)) reset();
      }
      if (compressed && size > 0) {
        try {
          await pipeline(this.readChunks(fh, entry, size), zlib.createZstdDecompress(), async (source) => {
            for await (const buffer of source) this.consume(path, entry, buffer);
          });
        } catch (error) {
          if (entry.offset === size || (await fh.stat({ bigint: true })).size >= info.size) throw error;
        }
      } else {
        for await (const chunk of this.readChunks(fh, entry, size)) {
          this.consume(path, entry, chunk);
          entry.boundary = chunk.length >= 64
            ? Buffer.from(chunk.subarray(-64))
            : Buffer.concat([entry.boundary.subarray(Math.max(0, entry.boundary.length + chunk.length - 64)), chunk]);
        }
      }
      const after = await fh.stat({ bigint: true });
      if (entry.offset === size) {
        if (after.size > info.size || sameFile(info, after)) {
          entry.signature = info;
          return true;
        }
      }
      reset();
      info = after;
    }
    return false;
  }

  async read(provider: string, sessionId: string | null, cwd: string, fallbackModel?: string | null): Promise<Stats> {
    if (provider === "antigravity") return this.antigravity.read(sessionId, fallbackModel);
    if (provider !== "codex" && provider !== "claude") return emptyStats(provider, "unsupported");
    if (!sessionId) return emptyStats(provider, "unavailable");
    const path = await this.locate(provider, sessionId, cwd);
    if (!path) return emptyStats(provider, "unavailable");
    const compressed = path.endsWith(".zst");
    if (compressed && typeof zlib.createZstdDecompress !== "function") return emptyStats(provider, "unavailable");

    for (;;) {
      let fh: FileHandle | undefined;
      let entry: CachedSession | undefined;
      let owned = false;
      try {
        const pending = this.cache.get(path)?.busy;
        if (pending) await pending;
        fh = await open(path, "r");
        const previous = this.cache.get(path);
        const signature = previous?.signature;
        const info = await fh.stat({ bigint: true });
        entry = this.cache.get(path);
        if (entry?.busy || entry !== previous || entry?.signature !== signature) continue;
        entry ??= {
          fold: new SessionFold(provider), offset: 0, signature: null,
          tailChunks: [], decoder: new StringDecoder("utf8"), boundary: Buffer.alloc(0), busy: null,
        };
        this.cache.delete(path);
        this.cache.set(path, entry);
        if (entry.signature && sameFile(entry.signature, info)) return entry.fold.snapshot(fallbackModel);
        owned = true;
        entry.busy = this.refresh(fh, info, path, entry, provider, compressed);
        this.evict();
        if (await entry.busy) return entry.fold.snapshot(fallbackModel);
        return emptyStats(provider, "unavailable");
      } catch (error) {
        if (owned || !this.cache.get(path)?.busy) this.cache.delete(path);
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          if (provider === "codex") this.codexPaths.delete(sessionId);
          return emptyStats(provider, "unavailable");
        }
        throw error;
      } finally {
        if (owned) entry!.busy = null;
        this.evict();
        await fh?.close();
      }
    }
  }

  clear() {
    this.antigravity.clear();
    this.cache.clear();
    this.codexPaths.clear();
    this.codexMisses.clear();
    this.codexFiles = [];
    this.indexAt = -Infinity;
    this.warnedPaths.clear();
  }
}
