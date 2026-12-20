import type { BigIntStats } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import * as zlib from "node:zlib";

interface CachedFile<C> {
  context: C;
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

export async function fileStat(path: string): Promise<BigIntStats | null> {
  try {
    const info = await stat(path, { bigint: true });
    return info.isFile() ? info : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Reads appended JSONL bytes and retains each file's offset and unfinished line. */
export class JsonlFollower<C> {
  private cache = new Map<string, CachedFile<C>>();
  private warnedPaths = new Set<string>();

  constructor(
    private readonly onRow: (context: C, row: unknown) => void,
    private readonly onReset: (context: C) => void,
  ) {}

  private evict() {
    while (this.cache.size > 32) {
      const idle = [...this.cache].find(([, entry]) => !entry.busy);
      if (!idle) return;
      this.cache.delete(idle[0]);
    }
  }

  private consume(path: string, entry: CachedFile<C>, buffer: Buffer) {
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
      this.onRow(entry.context, row);
    }
    if (start < chunk.length) entry.tailChunks.push(chunk.slice(start));
  }

  private async *readChunks(fh: FileHandle, entry: CachedFile<C>, size: number) {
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
    entry: CachedFile<C>,
    compressed: boolean,
  ): Promise<boolean> {
    const reset = () => {
      entry.offset = 0;
      entry.signature = null;
      entry.tailChunks = [];
      entry.decoder = new StringDecoder("utf8");
      entry.boundary = Buffer.alloc(0);
      this.onReset(entry.context);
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

  async read(path: string, create: () => C, compressed = false): Promise<C | null> {
    for (;;) {
      let fh: FileHandle | undefined;
      let entry: CachedFile<C> | undefined;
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
          context: create(), offset: 0, signature: null,
          tailChunks: [], decoder: new StringDecoder("utf8"), boundary: Buffer.alloc(0), busy: null,
        };
        this.cache.delete(path);
        this.cache.set(path, entry);
        if (entry.signature && sameFile(entry.signature, info)) return entry.context;
        owned = true;
        entry.busy = this.refresh(fh, info, path, entry, compressed);
        this.evict();
        return await entry.busy ? entry.context : null;
      } catch (error) {
        if (owned || !this.cache.get(path)?.busy) this.cache.delete(path);
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      } finally {
        if (owned) entry!.busy = null;
        this.evict();
        await fh?.close();
      }
    }
  }

  clear() {
    this.cache.clear();
    this.warnedPaths.clear();
  }
}
