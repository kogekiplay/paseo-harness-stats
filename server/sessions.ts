import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import * as zlib from "node:zlib";
import { emptyStats, type Stats } from "../shared/stats";
import { AntigravityReader } from "./antigravity";
import { SessionFold } from "./fold";
import { fileStat, JsonlFollower } from "./jsonl-follower";
import { mergeKimiStats } from "./kimi";

type LogProvider = "codex" | "claude";

interface FoldContext {
  kind: "log";
  provider: LogProvider;
  fold: SessionFold;
}

interface KimiContext {
  kind: "kimi";
  agent: string;
  fold: SessionFold;
}

type FileContext = FoldContext | KimiContext;

/** Turn numbers repeat across Kimi agent logs, so prefix them before folding. */
function scopedKimiRow(agent: string, value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const row = { ...(value as Record<string, unknown>) };
  if (row.turnId !== undefined) row.turnId = `${agent}:${String(row.turnId)}`;
  const event = row.event;
  if (typeof event === "object" && event !== null && !Array.isArray(event)) {
    const scoped = { ...(event as Record<string, unknown>) };
    if (scoped.turnId !== undefined) scoped.turnId = `${agent}:${String(scoped.turnId)}`;
    row.event = scoped;
  }
  return row;
}

/** Reads appended codex, Claude and Kimi session logs plus Antigravity databases. */
export class SessionReader {
  private follower: JsonlFollower<FileContext>;
  private codexPaths = new Map<string, { catalog: string[]; paths: string[] }>();
  private codexMisses = new Map<string, number>();
  private codexFiles: string[] = [];
  private kimiPaths = new Map<string, { catalog: string[]; paths: string[] }>();
  private kimiFiles: string[] = [];
  private indexAt = -Infinity;
  private indexing: Promise<void> | null = null;
  private antigravity: AntigravityReader;

  private roots: { codex: string; claude: string; kimi: string };

  constructor(
    roots: { codex: string; claude: string; kimi?: string } = {
      codex: process.env.CODEX_HOME || join(homedir(), ".codex"),
      claude: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
      kimi: process.env.KIMI_CODE_HOME || join(homedir(), ".kimi-code"),
    },
    antigravityRoot?: string,
  ) {
    this.roots = {
      codex: roots.codex,
      claude: roots.claude,
      kimi: roots.kimi ?? process.env.KIMI_CODE_HOME ?? join(homedir(), ".kimi-code"),
    };
    this.follower = new JsonlFollower<FileContext>(
      (context, row) => context.fold.apply(
        context.kind === "kimi" ? scopedKimiRow(context.agent, row) : row,
      ),
      (context) => {
        if (context.kind === "kimi") context.fold = new SessionFold("kimi");
        else context.fold = new SessionFold(context.provider);
      },
    );
    this.antigravity = new AntigravityReader(antigravityRoot);
  }

  private async indexLogs() {
    if (this.indexing) return this.indexing;
    this.indexing = (async () => {
      const codexRoot = join(this.roots.codex, "sessions");
      try {
        const files = await readdir(codexRoot, { recursive: true });
        this.codexFiles = files.filter((file) => /^rollout-.*\.jsonl(?:\.zst)?$/.test(basename(file)))
          .map((file) => join(codexRoot, file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        this.codexFiles = [];
      }
      const kimiRoot = join(this.roots.kimi, "sessions");
      try {
        const workspaces = await readdir(kimiRoot);
        const perWorkspace = await Promise.all(workspaces.map(async (workspace) => {
          try {
            const files = await readdir(join(kimiRoot, workspace), { recursive: true });
            return files.filter((file) => basename(file) === "wire.jsonl")
              .map((file) => join(kimiRoot, workspace, file));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
            throw error;
          }
        }));
        this.kimiFiles = perWorkspace.flat();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        this.kimiFiles = [];
      }
      this.indexAt = Date.now();
    })();
    try {
      await this.indexing;
    } finally {
      this.indexing = null;
    }
  }

  private async newest(paths: string[]) {
    const candidates = await Promise.all(paths.map(async (path) => ({ path, info: await fileStat(path) })));
    const live = candidates.filter(({ info }) => info !== null);
    live.sort((a, b) => {
      if (a.info!.mtimeNs !== b.info!.mtimeNs) return a.info!.mtimeNs > b.info!.mtimeNs ? -1 : 1;
      return Number(a.path.endsWith(".zst")) - Number(b.path.endsWith(".zst")) || b.path.localeCompare(a.path);
    });
    return { best: live[0]?.path ?? null, paths: live.map(({ path }) => path) };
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
      await this.indexLogs();
      catalog = this.codexFiles;
      paths = catalog.filter((file) => match.test(basename(file)));
    }
    let result = await this.newest(paths);
    if (result.paths.length < paths.length) {
      this.codexPaths.delete(sessionId);
      await this.indexLogs();
      catalog = this.codexFiles;
      paths = catalog.filter((file) => match.test(basename(file)));
      result = await this.newest(paths);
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

  private async locateKimi(sessionId: string, cwd: string): Promise<string[]> {
    if (this.indexing) await this.indexing;
    const matches = (files: string[]) => files.filter((file) =>
      basename(join(file, "..", "..", "..")) === sessionId);
    const key = `${sessionId}\0${cwd}`;
    const cached = this.kimiPaths.get(key);
    let catalog = this.kimiFiles;
    let paths = cached?.catalog === catalog ? cached.paths : matches(catalog);
    if (Date.now() - this.indexAt >= 15_000 || (paths.length === 0 && cached === undefined)) {
      await this.indexLogs();
      catalog = this.kimiFiles;
      paths = matches(catalog);
    }
    // One session directory holds every agent log; a copy in another workspace must not be merged in.
    const byDirectory = new Map<string, string[]>();
    for (const path of paths) {
      const directory = join(path, "..", "..", "..");
      byDirectory.set(directory, [...(byDirectory.get(directory) ?? []), path]);
    }
    const slug = isAbsolute(cwd) ? `wd_${basename(cwd).replace(/[^a-zA-Z0-9]/g, "_")}_` : null;
    const directories = [...byDirectory.keys()].sort((a, b) =>
      Number(basename(join(b, "..")).startsWith(slug ?? "\0")) -
      Number(basename(join(a, "..")).startsWith(slug ?? "\0")) ||
      b.localeCompare(a));
    const directory = directories[0];
    if (!directory) {
      this.kimiPaths.delete(key);
      return [];
    }
    const live = (await this.newest(byDirectory.get(directory)!)).paths;
    if (live.length === 0) {
      this.kimiPaths.delete(key);
      return [];
    }
    this.kimiPaths.set(key, { catalog, paths: byDirectory.get(directory)! });
    return live;
  }

  async locate(provider: LogProvider, sessionId: string, cwd: string): Promise<string | null> {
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

  private async readKimi(sessionId: string, cwd: string, fallbackModel?: string | null): Promise<Stats> {
    if (!/^session_[a-zA-Z0-9_-]+$/.test(sessionId)) return emptyStats("kimi", "unavailable");
    const paths = await this.locateKimi(sessionId, cwd);
    if (paths.length === 0) return emptyStats("kimi", "unavailable");
    const parts = await Promise.all(paths.map(async (path) => {
      const agent = basename(join(path, ".."));
      const context = await this.follower.read(path, () => ({
        kind: "kimi", agent, fold: new SessionFold("kimi"),
      }));
      return context?.fold.snapshot(fallbackModel) ?? null;
    }));
    const live = parts.filter((part): part is Stats => part !== null);
    return live.length === 0 ? emptyStats("kimi", "unavailable") : mergeKimiStats(live);
  }

  async read(provider: string, sessionId: string | null, cwd: string, fallbackModel?: string | null): Promise<Stats> {
    if (provider === "antigravity") return this.antigravity.read(sessionId, fallbackModel);
    if (provider === "kimi") return this.readKimi(sessionId ?? "", cwd, fallbackModel);
    if (provider !== "codex" && provider !== "claude") return emptyStats(provider, "unsupported");
    if (!sessionId) return emptyStats(provider, "unavailable");
    if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) return emptyStats(provider, "unavailable");
    const path = await this.locate(provider, sessionId, cwd);
    if (!path) return emptyStats(provider, "unavailable");
    const compressed = path.endsWith(".zst");
    if (compressed && typeof zlib.createZstdDecompress !== "function") return emptyStats(provider, "unavailable");
    const context = await this.follower.read(
      path,
      () => ({ kind: "log", provider, fold: new SessionFold(provider) }),
      compressed,
    );
    if (!context) {
      if (provider === "codex") this.codexPaths.delete(sessionId);
      return emptyStats(provider, "unavailable");
    }
    return context.fold.snapshot(fallbackModel);
  }

  clear() {
    this.antigravity.clear();
    this.follower.clear();
    this.codexPaths.clear();
    this.codexMisses.clear();
    this.codexFiles = [];
    this.kimiPaths.clear();
    this.kimiFiles = [];
    this.indexAt = -Infinity;
  }
}
