import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type * as Sqlite from "node:sqlite";
import { aggregateSessionCost } from "../shared/pricing";
import { emptyStats, type Stats } from "../shared/stats";
import { fields, firstIndex, milliseconds } from "./antigravity-protobuf";
import { TurnUsageAccumulator } from "./fold";

const provider = "antigravity";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const decoder = new TextDecoder();
const userStep = 14;
const plannerStep = 15;
const toolStep = 132;

function conversationId(handle: string | null): string | null {
  if (!handle) return null;
  if (uuid.test(handle)) return handle;
  if (!handle.startsWith("plugin:")) return null;
  try {
    const value = JSON.parse(handle.slice("plugin:".length));
    if (value?.version !== 1) return null;
    const id = value.data?.sessionId ?? value.data?.conversationId;
    return typeof id === "string" && uuid.test(id) ? id : null;
  } catch {
    return null;
  }
}

function tokens(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function text(value: unknown): string | undefined {
  return value instanceof Uint8Array ? decoder.decode(value) : undefined;
}

function responseUsage(raw: number | Uint8Array | undefined) {
  if (!(raw instanceof Uint8Array)) return undefined;
  const usage = new Map(fields(raw));
  const reasoningTokens = usage.has(9) ? tokens(usage.get(9)) : undefined;
  return {
    id: text(usage.get(11)),
    tokens: {
      uncachedInputTokens: tokens(usage.get(2)),
      cachedTokens: usage.has(5) ? tokens(usage.get(5)) : undefined,
      cacheWriteTokens: usage.has(4) ? tokens(usage.get(4)) : undefined,
      // The total already includes thinking when the CLI reports it.
      outputTokens: usage.has(3) ? tokens(usage.get(3)) : (reasoningTokens ?? 0) + tokens(usage.get(10)),
      reasoningTokens,
    },
  };
}

interface PlannerStep {
  startedAtMs: number | null;
  firstAtMs: number | null;
  completedAtMs: number | null;
  messageId: string | undefined;
  usage: ReturnType<typeof responseUsage>;
}

interface SessionSummary {
  stats: Stats;
  turns: TurnUsageAccumulator[];
  snapshot?: { fallback: string; stats: Stats };
}

interface Generation {
  usage: ReturnType<typeof responseUsage>;
  index?: number;
  ttft: number | null;
  stream: number | null;
  model?: string;
}

function decodeRow<T>(decode: () => T): T | undefined {
  try {
    return decode();
  } catch {
    return undefined;
  }
}

function billed(usage: Generation["usage"]): boolean {
  if (!usage) return false;
  const { uncachedInputTokens, cachedTokens = 0, cacheWriteTokens = 0, outputTokens } = usage.tokens;
  return uncachedInputTokens + cachedTokens + cacheWriteTokens + outputTokens > 0;
}

function generationCompleteness(entry: Generation): number {
  return Number(entry.index !== undefined) * 16 +
    Number(billed(entry.usage)) * 8 + Number(!!entry.model) * 4 +
    Number(entry.ttft !== null) * 2 + Number(entry.stream !== null);
}

function mergeGeneration(preferred: Generation, other: Generation): Generation {
  return {
    usage: billed(preferred.usage) ? preferred.usage : other.usage ?? preferred.usage,
    index: preferred.index ?? other.index,
    model: preferred.model ?? other.model,
    ttft: preferred.ttft ?? other.ttft,
    stream: preferred.stream ?? other.stream,
  };
}

/** Reads aggregate fields from the CLI's generator and step metadata. */
function summarize(db: Sqlite.DatabaseSync): SessionSummary {
  const stats: Stats = emptyStats(provider);
  stats.modelMs = null;
  const generationSteps = new Set<number>();
  const prompts: { idx: number; usage: TurnUsageAccumulator }[] = [];
  const fallback = new TurnUsageAccumulator("initial", provider);
  for (const row of db.prepare(
    `SELECT idx, metadata FROM steps WHERE step_type = ${userStep} ORDER BY idx`,
  ).iterate()) {
    const idx = Number(row.idx);
    const usage = new TurnUsageAccumulator(String(idx), provider);
    if (row.metadata instanceof Uint8Array) {
      const raw = row.metadata;
      usage.start(decodeRow(() => milliseconds(new Map(fields(raw)).get(1))) ?? null);
    }
    prompts.push({ idx, usage });
  }

  function findTurn(index: number | undefined) {
    if (index === undefined) return fallback;
    let low = 0;
    let high = prompts.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (prompts[middle].idx < index) low = middle + 1;
      else high = middle;
    }
    return prompts[low - 1]?.usage ?? fallback;
  }

  const planners = new Map<number, PlannerStep>();
  const plannerIndices = new Map<string, number>();
  const lastTool = new Map<TurnUsageAccumulator, number>();
  const lastCompletedPlanner = new Map<TurnUsageAccumulator, number>();
  let hasTools = false;
  let toolMs: number | null = null;
  for (const row of db.prepare(
    `SELECT idx, step_type, metadata FROM steps WHERE step_type IN (${plannerStep}, ${toolStep}) ORDER BY idx`,
  ).iterate()) {
    const index = Number(row.idx);
    const turn = findTurn(index);
    if (row.step_type === toolStep) lastTool.set(turn, index);
    const raw = row.metadata;
    if (!(raw instanceof Uint8Array)) continue;
    const metadata = decodeRow(() => new Map(fields(raw)));
    if (!metadata) continue;
    if (row.step_type === plannerStep) {
      const planner = decodeRow(() => ({
        startedAtMs: milliseconds(metadata.get(1)),
        firstAtMs: milliseconds(metadata.get(6)),
        completedAtMs: milliseconds(metadata.get(7)),
        messageId: text(metadata.get(12)),
        usage: responseUsage(metadata.get(9)),
      }));
      if (!planner) continue;
      planners.set(index, planner);
      if (planner.usage?.id) plannerIndices.set(planner.usage.id, index);
      if (planner.completedAtMs !== null) lastCompletedPlanner.set(turn, index);
    } else if (metadata.has(4)) {
      hasTools = true;
      const timing = decodeRow(() => ({
        start: milliseconds(metadata.get(32)), end: milliseconds(metadata.get(8)),
      }));
      if (!timing) continue;
      const { start, end } = timing;
      if (start !== null && start > 0 && end !== null && end >= start)
        toolMs = (toolMs ?? 0) + (end - start);
    }
  }

  const responses = new Set<string>();
  function addResponse(
    usage: ReturnType<typeof responseUsage>,
    index: number | undefined,
    ttft: number | null,
    modelMs: number | null,
    model?: string,
  ) {
    if (!usage) return false;
    const { id } = usage;
    if (id && responses.has(id)) return true;

    const { uncachedInputTokens, cachedTokens, cacheWriteTokens, outputTokens } = usage.tokens;
    const input = uncachedInputTokens + (cachedTokens ?? 0) + (cacheWriteTokens ?? 0);
    const output = outputTokens;
    if (input + output === 0) return false;
    if (id) responses.add(id);
    stats.steps++;
    const turn = findTurn(index);
    const planner = index === undefined ? undefined : planners.get(index);
    if (planner) {
      if (turn === fallback) turn.start(planner.startedAtMs);
      turn.complete(planner.completedAtMs);
      turn.addMessage(planner.messageId);
      turn.addMessage(planner.usage?.id);
    }
    turn.addMessage(id);
    turn.addModel(model);
    turn.addStep({
      ...usage.tokens,
      model,
      timestampMs: planner?.completedAtMs ?? planner?.startedAtMs ?? null,
    });
    stats.inputTokens += input;
    stats.cachedTokens += cachedTokens ?? 0;
    stats.cacheWriteTokens += cacheWriteTokens ?? 0;
    stats.outputTokens += output;
    if (ttft !== null && ttft > 0 && (modelMs === null || ttft <= modelMs)) {
      stats.ttftMs += ttft;
      stats.ttftSteps++;
    }
    if (modelMs !== null && modelMs > 0 && output > 0) {
      stats.modelMs = (stats.modelMs ?? 0) + modelMs;
      stats.timedOutputTokens += output;
    }
    return true;
  }

  const generations: { metadata: Generation; score: number }[] = [];
  const generationIds = new Map<string, number>();
  for (const row of db.prepare("SELECT data FROM gen_metadata ORDER BY idx").iterate()) {
    const raw = row.data;
    if (!(raw instanceof Uint8Array)) continue;
    const generation = decodeRow((): Generation | undefined => {
      let chat: Uint8Array | undefined;
      let index: number | undefined;
      for (const [tag, value] of fields(raw)) {
        if (tag === 1 && value instanceof Uint8Array) chat = value;
        if (tag === 2 && index === undefined) index = firstIndex(value);
      }
      if (!chat) return;
      const metadata = new Map(fields(chat));
      const model = text(metadata.get(19));
      return {
        usage: responseUsage(metadata.get(4)), index,
        ttft: milliseconds(metadata.get(11)), stream: milliseconds(metadata.get(12)),
        model: model && !/[^ -~]/.test(model) ? model : undefined,
      };
    });
    if (!generation) continue;
    const id = generation.usage?.id;
    const existing = id ? generationIds.get(id) : undefined;
    const score = generationCompleteness(generation);
    if (existing !== undefined) {
      const group = generations[existing];
      group.metadata = score > group.score
        ? mergeGeneration(generation, group.metadata)
        : mergeGeneration(group.metadata, generation);
      group.score = Math.max(score, group.score);
    } else {
      if (id) generationIds.set(id, generations.length);
      generations.push({ metadata: generation, score });
    }
  }
  for (const { metadata: generation } of generations) {
    const { usage, ttft, stream, model } = generation;
    const index = generation.index ?? (usage?.id ? plannerIndices.get(usage.id) : undefined);
    const counted = addResponse(usage, index, ttft, ttft !== null && stream !== null ? ttft + stream : null, model);
    if (index !== undefined && counted) generationSteps.add(index);
  }

  for (const [index, planner] of planners) {
    if (generationSteps.has(index)) continue;
    // A completed planner response can reach the step table before its generator record.
    const { startedAtMs: start, firstAtMs: first, completedAtMs: finish } = planner;
    addResponse(
      planner.usage,
      index,
      start !== null && first !== null ? first - start : null,
      start !== null && finish !== null ? finish - start : null,
    );
  }
  const turns = [fallback, ...prompts.map(({ usage }) => usage)].filter((turn) => turn.billed);
  for (const turn of turns) {
    turn.setClosed((lastTool.get(turn) ?? -Infinity) <= (lastCompletedPlanner.get(turn) ?? -Infinity));
  }
  stats.turns = turns.length;
  stats.toolMs = hasTools ? toolMs : 0;
  return { stats, turns };
}

function snapshot(summary: SessionSummary, fallbackModel?: string | null): Stats {
  const fallback = fallbackModel?.trim() ?? "";
  if (summary.snapshot?.fallback === fallback) return summary.snapshot.stats;
  const turnUsages = summary.turns.map((turn, index) => turn.snapshot(index + 1, fallback));
  const cost = aggregateSessionCost(turnUsages);
  Object.freeze(turnUsages);
  Object.freeze(cost?.ratesPerMillion);
  Object.freeze(cost);
  const stats = Object.freeze({ ...summary.stats, turnUsages, ...(cost && { cost }) });
  summary.snapshot = { fallback, stats };
  return stats;
}

async function fingerprint(path: string): Promise<string | null> {
  try {
    const file = await stat(path, { bigint: true });
    return file.isFile() ? `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}` : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export class AntigravityReader {
  private cache = new Map<string, { signature: string; summary: SessionSummary }>();

  constructor(private root = join(homedir(), ".gemini", "antigravity-cli")) {}

  async read(handle: string | null, fallbackModel?: string | null): Promise<Stats> {
    const id = conversationId(handle);
    const sqlite = process.getBuiltinModule?.("node:sqlite") as typeof Sqlite | undefined;
    if (!id || !sqlite) return emptyStats(provider, "unavailable");
    const path = join(this.root, "conversations", `${id}.db`);
    const [main, wal] = await Promise.all([fingerprint(path), fingerprint(`${path}-wal`)]);
    if (!main) return emptyStats(provider, "unavailable");
    const signature = `${main}/${wal ?? ""}`;
    const cached = this.cache.get(path);
    if (cached?.signature === signature) return snapshot(cached.summary, fallbackModel);
    const directory = await realpath(join(this.root, "conversations"));
    const file = join(directory, `${id}.db`);
    if (await realpath(path) !== file) return emptyStats(provider, "unavailable");

    let db: Sqlite.DatabaseSync | undefined;
    try {
      db = new sqlite.DatabaseSync(file, { readOnly: true, timeout: 1000 });
      // One snapshot keeps prompt boundaries, tools and generations in sync while agy writes.
      db.exec("BEGIN");
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('steps', 'gen_metadata')").all();
      const summary = tables.length === 2
        ? summarize(db)
        : { stats: emptyStats(provider, "unavailable"), turns: [] };
      this.cache.delete(path);
      this.cache.set(path, { signature, summary });
      if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value!);
      return snapshot(summary, fallbackModel);
    } catch (error) {
      const { code, errcode, message } = error as { code?: string; errcode?: number; message?: string };
      if (cached && (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" ||
          (errcode !== undefined && [5, 6].includes(errcode & 255)) ||
          /database(?: table)? is (?:busy|locked)/i.test(message ?? ""))) {
        return snapshot(cached.summary, fallbackModel);
      }
      throw error;
    } finally {
      db?.close();
    }
  }

  clear() {
    this.cache.clear();
  }
}
