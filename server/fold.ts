import { emptyStats, type Stats, type TurnUsage } from "../shared/stats";
import {
  aggregateSessionCost, normalizeModelId, priceStep, sameBaseRates, toCostBreakdown,
  type PicoUsdBreakdown,
} from "../shared/pricing";
import { setTurnClosed } from "./turn-closure";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
const reportedCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const count = (value: unknown): number => reportedCount(value) ?? 0;
const time = (value: unknown): number => (typeof value === "string" ? Date.parse(value) : NaN);
const epochMs = (value: unknown): number | undefined => {
  const timestamp = reportedCount(value);
  return timestamp !== undefined && timestamp < 1e12 ? timestamp * 1000 : timestamp;
};
const modelName = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const optionalTokens = ["cachedTokens", "cacheWriteTokens", "reasoningTokens"] as const;
type OptionalTokens = Partial<Pick<TurnUsage, (typeof optionalTokens)[number]>>;
type StepTokens = Pick<TurnUsage, "uncachedInputTokens" | "outputTokens"> & OptionalTokens & {
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  model?: string | null;
  timestampMs?: number | null;
};

function stepUsage(step: StepTokens): Usage {
  const cached = step.cachedTokens ?? 0;
  const write = step.cacheWriteTokens ?? 0;
  return { input: step.uncachedInputTokens + cached + write, cached, write, output: step.outputTokens };
}

type PricedStep = NonNullable<ReturnType<typeof priceStep>>;
type StepRates = Pick<PricedStep, "ratesPerMillion" | "hasCacheWrite" | "cacheWriteRate">;

function addPicoUsd(target: PicoUsdBreakdown, source: PicoUsdBreakdown, multiplier: bigint) {
  target.uncachedInput += source.uncachedInput * multiplier;
  target.cachedInput += source.cachedInput * multiplier;
  target.cacheWrite += source.cacheWrite * multiplier;
  target.output += source.output * multiplier;
}

function summarizeRates(steps: StepRates[]) {
  const base = steps[0].ratesPerMillion;
  if (!steps.every(({ ratesPerMillion }) => sameBaseRates(base, ratesPerMillion))) return undefined;

  const writeRates = new Set(steps.filter(({ hasCacheWrite }) => hasCacheWrite)
    .map(({ cacheWriteRate }) => cacheWriteRate));
  const cacheWrite = writeRates.size === 1 ? writeRates.values().next().value : undefined;
  return { ...base, ...(cacheWrite !== undefined && { cacheWrite }) };
}

/** Queues metadata as it arrives and supports replacing a streamed usage snapshot. */
export class TurnUsageAccumulator {
  private messageIds = new Set<string>();
  private models = new Set<string>();
  private pricingModels = new Map<string, string>();
  private deferredSteps = new Map<StepTokens, number>();
  private observedAt = new WeakMap<StepTokens, number>();
  private stepPrices = new WeakMap<StepTokens, PricedStep>();
  private pricedSteps = 0;
  private picoUsd: PicoUsdBreakdown = { uncachedInput: 0n, cachedInput: 0n, cacheWrite: 0n, output: 0n };
  private rateGroups = new Map<string, { count: number; rates: StepRates }>();
  private reports = { cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  private usage: Omit<TurnUsage, "turnNumber" | "routes" | "messageIds">;
  private closed?: boolean;
  private revision = 0;
  private snapshotRevision = -1;
  private snapshots = new Map<string, TurnUsage>();

  constructor(turnId: string, private provider: string) {
    this.usage = {
      turnId,
      startedAtMs: null,
      completedAtMs: null,
      steps: 0,
      inputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };
  }

  get billed() {
    return this.usage.steps > 0;
  }

  identify(turnId: string) {
    if (this.usage.turnId === turnId) return;
    this.usage.turnId = turnId;
    this.revision++;
  }

  start(value: number | null) {
    if (value !== null && reportedCount(value) !== undefined &&
        (this.usage.startedAtMs === null || value < this.usage.startedAtMs)) {
      this.usage.startedAtMs = value;
      this.revision++;
    }
  }

  complete(value: number | null) {
    if (value !== null && reportedCount(value) !== undefined &&
        (this.usage.completedAtMs === null || value > this.usage.completedAtMs)) {
      this.usage.completedAtMs = value;
      this.revision++;
    }
  }

  setClosed(closed: boolean | undefined) {
    if (this.closed === closed) return;
    this.closed = closed;
    this.revision++;
  }

  addMessage(value: unknown) {
    if (typeof value === "string" && !this.messageIds.has(value)) {
      this.messageIds.add(value);
      this.revision++;
    }
  }

  addModel(value: unknown) {
    const model = modelName(value);
    if (model && !this.models.has(model)) {
      this.models.add(model);
      this.pricingModels.set(normalizeModelId(model), model);
      this.revision++;
    }
  }

  private adjustPrice(step: StepTokens, direction: 1 | -1) {
    const model = modelName(step.model);
    if (direction === 1 && model) this.pricingModels.set(normalizeModelId(model), model);
    if (!model || step.timestampMs == null) {
      const count = (this.deferredSteps.get(step) ?? 0) + direction;
      if (count > 0) {
        this.deferredSteps.set(step, count);
        if (step.timestampMs == null && !this.observedAt.has(step)) this.observedAt.set(step, Date.now());
      }
      else this.deferredSteps.delete(step);
      return;
    }
    const price = direction === 1 ? priceStep(step) : this.stepPrices.get(step);
    if (!price) return;
    if (direction === 1) this.stepPrices.set(step, price);
    else this.stepPrices.delete(step);

    this.pricedSteps += direction;
    addPicoUsd(this.picoUsd, price.picoUsd, BigInt(direction));
    const { ratesPerMillion: { uncachedInput, cachedInput, output }, hasCacheWrite, cacheWriteRate } = price;
    const key = `${uncachedInput}/${cachedInput}/${output}/${hasCacheWrite ? cacheWriteRate : ""}`;
    const group = this.rateGroups.get(key);
    const count = (group?.count ?? 0) + direction;
    if (count > 0) this.rateGroups.set(key, { count, rates: price });
    else this.rateGroups.delete(key);
  }

  private adjustStep(step: StepTokens, direction: 1 | -1) {
    if (stepUsage(step).input + step.outputTokens === 0) return;
    this.revision++;
    const usage = this.usage;
    usage.steps += direction;
    usage.uncachedInputTokens = Math.max(0, usage.uncachedInputTokens + direction * step.uncachedInputTokens);
    usage.outputTokens = Math.max(0, usage.outputTokens + direction * step.outputTokens);
    for (const field of optionalTokens) {
      const count = step[field];
      if (count === undefined) continue;
      this.reports[field] += direction;
      if (this.reports[field] === 0) delete usage[field];
      else usage[field] = Math.max(0, (usage[field] ?? 0) + direction * count);
    }
    usage.inputTokens = usage.uncachedInputTokens + (usage.cachedTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
    usage.totalTokens = usage.inputTokens + usage.outputTokens;
    this.adjustPrice(step, direction);
  }

  addStep(step: StepTokens, previous?: StepTokens) {
    if (previous) this.adjustStep(previous, -1);
    this.adjustStep(step, 1);
  }

  snapshot(turnNumber: number, fallbackModel?: string | null): TurnUsage {
    const fallback = modelName(fallbackModel);
    if (this.snapshotRevision !== this.revision) {
      this.snapshots.clear();
      this.snapshotRevision = this.revision;
    }
    const cached = this.snapshots.get(fallback);
    if (cached?.turnNumber === turnNumber) return cached;
    const models = this.models.size > 0 ? [...this.models] : [fallback].filter(Boolean);
    const inferredModel = this.pricingModels.size === 1 ? this.pricingModels.values().next().value : fallback;
    const picoUsd = { ...this.picoUsd };
    const rates = [...this.rateGroups.values()].map((group) => group.rates);
    let pricedSteps = this.pricedSteps;
    for (const [step, count] of this.deferredSteps) {
      const price = priceStep({
        ...step,
        model: modelName(step.model) || inferredModel,
        timestampMs: step.timestampMs ?? this.usage.startedAtMs ?? this.usage.completedAtMs ?? this.observedAt.get(step),
      });
      if (!price) continue;
      addPicoUsd(picoUsd, price.picoUsd, BigInt(count));
      pricedSteps += count;
      rates.push(price);
    }
    const complete = pricedSteps === this.usage.steps;
    const turn: TurnUsage = {
      ...this.usage,
      turnNumber,
      messageIds: [...this.messageIds],
      routes: models.map((model) => Object.freeze({ provider: this.provider, model })),
      ...(pricedSteps > 0 && { cost: toCostBreakdown(picoUsd, complete, complete ? summarizeRates(rates) : undefined) }),
    };
    Object.freeze(turn.messageIds);
    Object.freeze(turn.routes);
    Object.freeze(turn.cost?.ratesPerMillion);
    Object.freeze(turn.cost);
    Object.freeze(turn);
    if (this.closed !== undefined) setTurnClosed(turn, this.closed);
    this.snapshots.delete(fallback);
    this.snapshots.set(fallback, turn);
    if (this.snapshots.size > 4) this.snapshots.delete(this.snapshots.keys().next().value!);
    return turn;
  }
}

interface Usage {
  input: number;
  cached: number;
  write: number;
  output: number;
}
interface LegacyStep {
  turn: TurnUsageAccumulator;
  step: StepTokens;
  responseId?: string;
}
function codexUsage(value: unknown): { usage: Usage; optional: OptionalTokens } {
  const u = record(value);
  const optional = {
    cachedTokens: reportedCount(u.cached_input_tokens),
    cacheWriteTokens: reportedCount(u.cache_write_input_tokens),
    reasoningTokens: reportedCount(u.reasoning_output_tokens),
  };
  return {
    usage: {
      input: count(u.input_tokens),
      cached: optional.cachedTokens ?? 0,
      write: optional.cacheWriteTokens ?? 0,
      output: count(u.output_tokens),
    },
    optional,
  };
}

function codexStep(input: number, output: number, optional: OptionalTokens): StepTokens {
  return {
    ...optional,
    uncachedInputTokens: Math.max(0, input - (optional.cachedTokens ?? 0) - (optional.cacheWriteTokens ?? 0)),
    outputTokens: output,
  };
}

/** Folds complete JSONL lines; content and tool arguments are never retained. */
export class SessionFold {
  private counters: ReturnType<typeof emptyStats>;
  private turn = "initial";
  private codexTurn: string | symbol = Symbol();
  private currentCodexModel: string | null = null;
  private usageTurns = new Map<string | symbol, TurnUsageAccumulator>();
  private turnModels = new Map<string | symbol, string>();
  private responses = new Map<string, TurnUsageAccumulator>();
  private modern = false;
  private lastCumulative: Usage | null = null;
  private legacyReported: OptionalTokens = {};
  private legacyPending = { cachedTokens: [] as LegacyStep[], cacheWriteTokens: [] as LegacyStep[] };
  private legacyMatches = new Map<TurnUsageAccumulator, LegacyStep[]>();
  private boundary = NaN;
  private requestStart: number | null = null;
  private firstOutput: number | null = null;
  private firstKind: "text" | "tool" | null = null;
  private lastUsageAt = NaN;
  private pendingTools = new Map<string, number>();
  private claudeMsgTurn = new Map<string, string>();
  private claudeSteps = new Map<string, StepTokens & { reportedCacheWriteTokens?: number }>();
  private claudeTimings = new Map<string, { tokens: number; ms: number }>();
  private chain = new Map<string, { parent: string | null; at: number; attachment: boolean }>();
  private claudeStarts = new Map<string, { start: number; first: number | null }>();
  private claudeTtft = new Map<string, number>();
  private claudeClosures = new Map<TurnUsageAccumulator, {
    messages: Map<string, boolean | undefined>;
    latest: string | undefined;
  }>();
  private kimiModel: string | null = null;
  private previousSnapshot?: { turns: TurnUsage[]; cost: Stats["cost"] };

  constructor(readonly provider: "codex" | "claude" | "kimi", private fallbackModel?: string | null) {
    this.counters = emptyStats(provider);
  }

  get stats(): ReturnType<typeof emptyStats> {
    return { ...this.counters, turnUsages: this.snapshotTurnUsages(this.fallbackModel) };
  }

  snapshot(fallbackModel?: string | null): Stats {
    const effectiveFallback = modelName(fallbackModel) || modelName(this.fallbackModel) || undefined;
    const turnUsages = this.snapshotTurnUsages(effectiveFallback);
    const previous = this.previousSnapshot;
    const unchanged = previous && turnUsages.length === previous.turns.length &&
      turnUsages.every((turn, index) => turn === previous.turns[index]);
    const cost = unchanged ? previous.cost : aggregateSessionCost(turnUsages);
    if (!unchanged) this.previousSnapshot = { turns: [...turnUsages], cost };
    return { ...this.counters, turnUsages, ...(cost && { cost: structuredClone(cost) }) };
  }

  private snapshotTurnUsages(fallbackModel?: string | null) {
    const usages: TurnUsage[] = [];
    for (const turn of this.usageTurns.values()) {
      if (turn.billed) usages.push(turn.snapshot(usages.length + 1, fallbackModel));
    }
    return usages;
  }

  private usageTurn(key: string | symbol) {
    let turn = this.usageTurns.get(key);
    if (!turn) {
      turn = new TurnUsageAccumulator(typeof key === "string" ? key : "initial", this.provider);
      if (this.provider === "codex") turn.setClosed(false);
      this.usageTurns.set(key, turn);
    }
    return turn;
  }

  private identifyCodexTurn(id: unknown) {
    if (typeof id !== "string") return;
    // A task start can lack an ID until the first turn context or usage record.
    if (typeof this.codexTurn === "symbol" && !this.usageTurns.has(id)) {
      const provisional = this.usageTurns.get(this.codexTurn);
      if (provisional) {
        provisional.identify(id);
        this.usageTurns.delete(this.codexTurn);
        this.usageTurns.set(id, provisional);
      }
      const model = this.turnModels.get(this.codexTurn);
      if (model) this.turnModels.set(id, model);
    }
    if (typeof this.codexTurn === "symbol") this.turnModels.delete(this.codexTurn);
    this.codexTurn = id;
  }

  private recordStep(turn: TurnUsageAccumulator, step: StepTokens, previous?: StepTokens) {
    const billed = turn.billed;
    turn.addStep(step, previous);
    this.counters.turns += Number(turn.billed) - Number(billed);
    const next = stepUsage(step);
    const prior = previous && stepUsage(previous);
    this.counters.steps += Number(next.input + next.output > 0) - Number(!!prior && prior.input + prior.output > 0);
    this.counters.inputTokens += next.input - (prior?.input ?? 0);
    this.counters.cachedTokens += next.cached - (prior?.cached ?? 0);
    this.counters.cacheWriteTokens += next.write - (prior?.write ?? 0);
    this.counters.outputTokens += next.output - (prior?.output ?? 0);
  }
  private timed(output: number, end: number) {
    const start = this.requestStart ?? this.boundary;
    const ms = end - start;
    if (Number.isFinite(ms) && ms >= 100 && ms <= 3_600_000 && output > 0) {
      this.counters.modelMs += ms;
      this.counters.timedOutputTokens += output;
      const first = this.firstOutput === null ? NaN : this.firstOutput - start;
      if (this.firstKind === "text" && first > 0 && first <= ms) {
        this.counters.ttftMs += first;
        this.counters.ttftSteps++;
      }
    }
    this.boundary = Math.max(end, Number.isFinite(this.boundary) ? this.boundary : end);
    this.lastUsageAt = end;
    this.requestStart = null;
    this.firstOutput = null;
    this.firstKind = null;
  }
  apply(value: unknown) {
    const row = record(value);
    if (this.provider === "codex") this.codex(row);
    else if (this.provider === "claude") this.claudeRow(row);
    else this.kimiRow(row);
  }

  /** Kimi records each model call once, as a step.end event with its own usage. */
  private static kimiTurnId(value: unknown): string | null {
    return typeof value === "number" ? String(value) : typeof value === "string" ? value : null;
  }

  private kimiRow(row: RecordValue) {
    const at = reportedCount(row.time);
    if (row.type === "usage.record") {
      const model = modelName(row.model) || modelName(record(row.replyModel).model);
      if (model) this.kimiModel = model;
      return;
    }
    if (row.type === "turn.prompt") {
      const turnId = SessionFold.kimiTurnId(row.turnId);
      if (!turnId) return;
      const turn = this.usageTurn(turnId);
      turn.start(at ?? null);
      turn.setClosed(false);
      return;
    }
    if (row.type === "turn.ended") {
      const turnId = SessionFold.kimiTurnId(row.turnId);
      if (!turnId) return;
      const turn = this.usageTurn(turnId);
      const models = [record(row.replyModel).model, ...(Array.isArray(row.modelSteps)
        ? row.modelSteps.map((step) => record(step).model)
        : [])];
      for (const model of models) turn.addModel(model);
      turn.complete(at ?? null);
      turn.setClosed(true);
      return;
    }
    if (row.type !== "context.append_loop_event") return;
    const event = record(row.event);
    if (event.type === "tool.call") {
      if (typeof event.toolCallId === "string" && at !== undefined) this.pendingTools.set(event.toolCallId, at);
      return;
    }
    if (event.type === "tool.result") {
      if (typeof event.toolCallId === "string" && at !== undefined) this.finishTool(event.toolCallId, at);
      return;
    }
    if (event.type !== "step.end") return;
    const turnId = SessionFold.kimiTurnId(event.turnId);
    if (!turnId) return;
    const usage = record(event.usage);
    const uncachedInputTokens = reportedCount(usage.inputOther);
    const cachedTokens = reportedCount(usage.inputCacheRead);
    const cacheWriteTokens = reportedCount(usage.inputCacheCreation);
    const outputTokens = reportedCount(usage.output);
    if (uncachedInputTokens === undefined && outputTokens === undefined) return;
    const turn = this.usageTurn(turnId);
    if (typeof event.messageId === "string") turn.addMessage(event.messageId);
    this.recordStep(turn, {
      uncachedInputTokens: uncachedInputTokens ?? 0,
      outputTokens: outputTokens ?? 0,
      cachedTokens,
      cacheWriteTokens,
      model: this.kimiModel ?? this.fallbackModel,
      timestampMs: at ?? null,
    });
    turn.complete(at ?? null);
    this.recordKimiTiming(outputTokens ?? 0, event);
  }

  private recordKimiTiming(output: number, event: RecordValue) {
    if (output <= 0) return;
    const ttft = reportedCount(event.llmFirstTokenLatencyMs);
    const decode = reportedCount(event.llmServerDecodeMs);
    const ms = (ttft ?? 0) + (decode ?? 0);
    if (ms < 100 || ms > 3_600_000) return;
    this.counters.modelMs += ms;
    this.counters.timedOutputTokens += output;
    if (ttft !== undefined && ttft > 0 && ttft <= ms) {
      this.counters.ttftMs += ttft;
      this.counters.ttftSteps++;
    }
  }

  private legacyCount(turn: TurnUsageAccumulator, p: RecordValue, at: number, timestampMs: number | null) {
    const info = record(p.info);
    if (!info.total_token_usage) return;
    const { usage, optional } = codexUsage(info.total_token_usage);
    const previous = this.lastCumulative;
    if (previous && (usage.input < previous.input || usage.output < previous.output)) {
      this.legacyReported = {};
      this.legacyPending = { cachedTokens: [], cacheWriteTokens: [] };
      this.lastCumulative = null;
    }
    const input = usage.input - (this.lastCumulative?.input ?? 0);
    const output = usage.output - (this.lastCumulative?.output ?? 0);
    this.lastCumulative = usage;

    const { cachedTokens, cacheWriteTokens, reasoningTokens } = optional;
    const responseId = p.response_id ?? info.response_id;
    const entry: LegacyStep = {
      turn,
      step: { uncachedInputTokens: input, outputTokens: output, model: this.currentCodexModel, timestampMs },
      responseId: typeof responseId === "string" ? responseId : undefined,
    };
    for (const [field, reported] of [["cachedTokens", cachedTokens], ["cacheWriteTokens", cacheWriteTokens]] as const) {
      const pending = this.legacyPending[field];
      if (reported === undefined) {
        if (input > 0) pending.push(entry);
        continue;
      }
      const last = this.legacyReported[field] ?? 0;
      let delta = reported >= last ? reported - last : reported;
      this.legacyReported[field] = reported;
      // Sparse cumulative reports can classify input already billed by an earlier step.
      // Allocate only from uncached input so each step keeps its original input total.
      for (let i = pending.length; i >= 0 && (i === pending.length || delta > 0); i--) {
        const candidate = i === pending.length ? entry : pending[i];
        const prior = candidate.step;
        const classified = Math.min(prior.uncachedInputTokens, delta);
        candidate.step = {
          ...prior,
          uncachedInputTokens: prior.uncachedInputTokens - classified,
          [field]: classified,
        };
        if (candidate !== entry) this.recordStep(candidate.turn, candidate.step, prior);
        delta -= classified;
      }
      pending.length = 0;
    }
    const matches = this.legacyMatches.get(turn);
    if (reasoningTokens !== undefined) {
      const last = this.legacyReported.reasoningTokens ?? 0;
      const delta = reasoningTokens >= last ? reasoningTokens - last : reasoningTokens;
      this.legacyReported.reasoningTokens = reasoningTokens;
      if (input + output > 0) entry.step.reasoningTokens = delta;
      else if (delta > 0 && matches?.length) {
        const candidate = matches[matches.length - 1];
        const prior = candidate.step;
        candidate.step = { ...prior, reasoningTokens: (prior.reasoningTokens ?? 0) + delta };
        this.recordStep(turn, candidate.step, prior);
      }
    }
    if (input + output === 0) return;
    turn.addModel(entry.step.model);
    this.recordStep(turn, entry.step);
    if (matches) matches.push(entry);
    else this.legacyMatches.set(turn, [entry]);
    if (timestampMs !== null) this.timed(output, at);
  }

  private takeLegacyMatch(turn: TurnUsageAccumulator, responseId: string, usage: Usage, timestampMs: number | null) {
    const entries = this.legacyMatches.get(turn);
    if (!entries) return undefined;
    let index = entries.findLastIndex((entry) => entry.responseId === responseId);
    if (index < 0) {
      // Old rollouts usually lack response IDs. Match only nearby records from the same turn.
      index = entries.findLastIndex(({ responseId, step }) =>
        responseId === undefined && stepUsage(step).input === usage.input && step.outputTokens === usage.output &&
        (timestampMs === null || step.timestampMs == null || Math.abs(timestampMs - step.timestampMs) <= 2000),
      );
    }
    if (index < 0) return undefined;
    const [entry] = entries.splice(index, 1);
    if (entries.length === 0) this.legacyMatches.delete(turn);
    return entry.step;
  }

  private codex(row: RecordValue) {
    const p = record(row.payload),
      at = time(row.timestamp);
    if (row.type === "session_meta") {
      this.currentCodexModel = modelName(p.model) || this.currentCodexModel;
    }
    const timestampMs = Number.isFinite(at) ? at : null;
    if (row.type === "event_msg") {
      if (p.type === "task_started") {
        this.codexTurn = typeof p.turn_id === "string" ? p.turn_id : Symbol();
        const turn = this.usageTurn(this.codexTurn);
        this.currentCodexModel = modelName(p.model) || this.currentCodexModel;
        if (this.currentCodexModel) this.turnModels.set(this.codexTurn, this.currentCodexModel);
        turn.addModel(p.model);
        if (typeof this.codexTurn === "symbol" && typeof row.timestamp === "string") {
          turn.identify(row.timestamp);
        }
        turn.start(epochMs(p.started_at) ?? at);
        this.boundary = at;
        this.pendingTools.clear();
        this.requestStart = null;
        this.firstOutput = null;
        this.firstKind = null;
      }
      if (p.type === "task_complete" || p.type === "task_completed" || p.type === "turn_aborted") {
        const turnId = typeof p.turn_id === "string" ? p.turn_id : this.codexTurn;
        if (typeof this.codexTurn === "symbol" && !this.usageTurns.has(turnId)) this.identifyCodexTurn(turnId);
        const turn = this.usageTurn(turnId);
        turn.complete(epochMs(p.completed_at) ?? at);
        if (p.type !== "turn_aborted") turn.setClosed(true);
        if (turnId !== this.codexTurn) return;
        this.boundary = NaN;
        this.pendingTools.clear();
        this.requestStart = null;
        this.firstOutput = null;
        this.firstKind = null;
      }
      if (p.type === "item_completed") {
        const item = record(p.item);
        if (
          (item.type === "Reasoning" || item.type === "AgentMessage") &&
          typeof p.started_at_ms === "number" &&
          Number.isFinite(p.started_at_ms)
        ) {
          this.requestStart ??= this.boundary;
          this.firstKind ??= "text";
          this.firstOutput = Math.min(this.firstOutput ?? p.started_at_ms, p.started_at_ms);
        }
      }
      if (p.type !== "token_count") return;
      const turn = this.usageTurn(this.codexTurn);
      turn.complete(at);
      if (!this.modern) this.legacyCount(turn, p, at, timestampMs);
      return;
    }
    if (row.type === "turn_context") {
      const turnId = typeof p.turn_id === "string" ? p.turn_id : this.codexTurn;
      if (!this.usageTurns.has(turnId)) this.identifyCodexTurn(turnId);
      const model = modelName(p.model);
      if (model) {
        if (turnId === this.codexTurn) this.currentCodexModel = model;
        this.turnModels.set(turnId, model);
      }
      const turn = this.usageTurn(turnId);
      turn.start(at);
      turn.addModel(model);
      if (turnId === this.codexTurn && Number.isFinite(at)) this.boundary = at;
    }
    if (row.type === "token_usage_record") {
      const id =
        typeof p.response_id === "string" ? p.response_id : String(row.ordinal ?? row.timestamp);
      const previousTurn = this.responses.get(id);
      if (previousTurn) {
        previousTurn.complete(at);
        return;
      }
      const { usage, optional } = codexUsage(p.usage);
      if (usage.input + usage.output === 0) return;
      if (!this.modern) {
        this.modern = true;
        this.legacyPending = { cachedTokens: [], cacheWriteTokens: [] };
      }
      const turnId = typeof p.turn_id === "string" ? p.turn_id : this.codexTurn;
      if (!this.usageTurns.has(turnId)) this.identifyCodexTurn(turnId);
      const turn = this.usageTurn(turnId);
      const previous = this.takeLegacyMatch(turn, id, usage, timestampMs);
      const model = modelName(p.model) || this.turnModels.get(turnId) || this.currentCodexModel;
      if (model && !this.turnModels.has(turnId)) this.turnModels.set(turnId, model);
      turn.addModel(model);
      turn.addMessage(p.response_id);
      turn.complete(at);
      this.responses.set(id, turn);
      for (const field of optionalTokens) optional[field] ??= previous?.[field];
      this.recordStep(turn, {
        ...codexStep(usage.input, usage.output, optional),
        model,
        timestampMs: timestampMs ?? previous?.timestampMs,
      }, previous);
      if (!previous && turnId === this.codexTurn && timestampMs !== null) this.timed(usage.output, at);
    }
    if (row.type === "response_item") {
      const userMessage = p.type === "message" && p.role !== "assistant";
      const assistantMessage = p.type === "message" && p.role === "assistant";
      if (!userMessage) {
        const turn = this.usageTurn(this.codexTurn);
        turn.complete(at);
        if (assistantMessage) turn.addMessage(p.id);
      }
      const output =
        p.type === "reasoning" ||
        assistantMessage ||
        p.type === "function_call" ||
        p.type === "custom_tool_call";
      if (
        output &&
        !(this.requestStart === null && at - this.lastUsageAt >= 0 && at - this.lastUsageAt <= 100)
      ) {
        this.requestStart ??= this.boundary;
        this.firstKind ??=
          p.type === "function_call" || p.type === "custom_tool_call" ? "tool" : "text";
      }
      if (userMessage && Number.isFinite(at)) this.boundary = at;
      if (
        (p.type === "function_call" || p.type === "custom_tool_call") &&
        typeof p.call_id === "string"
      ) {
        this.pendingTools.set(p.call_id, at);
      }
      if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
        if (typeof p.call_id === "string") this.finishTool(p.call_id, at);
        // A parallel batch resumes inference after its last result, not its first.
        if (this.pendingTools.size === 0) this.boundary = at;
      }
    }
  }

  private finishTool(id: string, end: number) {
    const start = this.pendingTools.get(id);
    if (start !== undefined && Number.isFinite(end - start))
      this.counters.toolMs += Math.max(0, end - start);
    this.pendingTools.delete(id);
  }

  private updateClaudeClosure(turn: TurnUsageAccumulator, id: string, billed: boolean, stop: unknown) {
    let state = this.claudeClosures.get(turn);
    if (!state) {
      state = { messages: new Map(), latest: undefined };
      this.claudeClosures.set(turn, state);
    }
    if (billed) {
      const previous = state.messages.has(id) ? state.messages.get(id) :
        state.latest !== undefined && state.messages.get(state.latest) === false ? false : undefined;
      if (!state.messages.has(id)) state.latest = id;
      const closed = stop === "tool_use" || stop === null ? false :
        stop === "end_turn" || stop === "stop_sequence" || stop === "max_tokens" ? true : previous;
      state.messages.set(id, closed);
    } else if (state.messages.delete(id) && id === state.latest) {
      for (const messageId of state.messages.keys()) state.latest = messageId;
      if (state.messages.size === 0) state.latest = undefined;
    }
    turn.setClosed(state.latest === undefined ? undefined : state.messages.get(state.latest));
  }

  private claudeRow(row: RecordValue) {
    if (row.isSidechain === true || row.isApiErrorMessage === true) return;
    const msg = record(row.message),
      at = time(row.timestamp);
    if (typeof row.uuid === "string")
      this.chain.set(row.uuid, {
        parent: typeof row.parentUuid === "string" ? row.parentUuid : null,
        at,
        attachment: row.type === "attachment",
      });
    const content = Array.isArray(msg.content) ? msg.content.map(record) : [];
    if (row.type === "user") {
      for (const block of content) {
        if (block.type === "tool_result" && typeof block.tool_use_id === "string")
          this.finishTool(block.tool_use_id, at);
      }
      if (!content.some((c) => c.type === "tool_result") && row.isMeta !== true) {
        this.turn = typeof row.uuid === "string" ? row.uuid : String(row.timestamp);
        this.usageTurn(this.turn).start(at);
      }
      this.boundary = at;
    }
    if (row.type !== "assistant") return;
    const turnId = typeof msg.id === "string" ? this.claudeMsgTurn.get(msg.id) ?? this.turn : this.turn;
    const turn = this.usageTurn(turnId);
    const model = modelName(msg.model);
    if (model !== "<synthetic>") {
      turn.complete(at);
      turn.addMessage(msg.id);
      turn.addMessage(row.uuid);
      turn.addModel(model);
    }
    if (typeof msg.id !== "string") return;
    this.claudeMsgTurn.set(msg.id, turnId);
    const previousStep = this.claudeSteps.get(msg.id);
    if (!msg.usage) {
      if (previousStep && stepUsage(previousStep).input + previousStep.outputTokens > 0) {
        this.updateClaudeClosure(turn, msg.id, true, msg.stop_reason);
      }
      return;
    }
    const raw = record(msg.usage);
    const creation = record(raw.cache_creation);
    const reported = {
      uncachedInputTokens: reportedCount(raw.input_tokens),
      cachedTokens: reportedCount(raw.cache_read_input_tokens),
      cacheWriteTokens: reportedCount(raw.cache_creation_input_tokens),
      cacheWrite5mTokens: reportedCount(creation.ephemeral_5m_input_tokens),
      cacheWrite1hTokens: reportedCount(creation.ephemeral_1h_input_tokens),
      outputTokens: reportedCount(raw.output_tokens),
      reasoningTokens: reportedCount(record(raw.output_tokens_details).thinking_tokens),
    };
    // Streamed blocks can omit fields already reported by an earlier block.
    const cacheWrite5mTokens = reported.cacheWrite5mTokens ?? previousStep?.cacheWrite5mTokens;
    const cacheWrite1hTokens = reported.cacheWrite1hTokens ?? previousStep?.cacheWrite1hTokens;
    const reportedCacheWriteTokens = reported.cacheWriteTokens ?? previousStep?.reportedCacheWriteTokens;
    const classifiedWrites = cacheWrite5mTokens === undefined && cacheWrite1hTokens === undefined
      ? undefined
      : (cacheWrite5mTokens ?? 0) + (cacheWrite1hTokens ?? 0);
    const step = {
      uncachedInputTokens: reported.uncachedInputTokens ?? previousStep?.uncachedInputTokens ?? 0,
      outputTokens: reported.outputTokens ?? previousStep?.outputTokens ?? 0,
      cachedTokens: reported.cachedTokens ?? previousStep?.cachedTokens,
      cacheWriteTokens: reportedCacheWriteTokens ?? classifiedWrites,
      reportedCacheWriteTokens,
      cacheWrite5mTokens,
      cacheWrite1hTokens,
      reasoningTokens: reported.reasoningTokens ?? previousStep?.reasoningTokens,
      model: model && model !== "<synthetic>" ? model : previousStep?.model,
      timestampMs: Number.isFinite(at) ? at : null,
    };
    const u = stepUsage(step);
    const billed = u.input + u.output > 0;
    if (!billed && !previousStep) return;
    for (const block of content) {
      if (billed && block.type === "tool_use" && typeof block.id === "string" && !this.pendingTools.has(block.id)) {
        this.pendingTools.set(block.id, at);
      }
    }
    this.claudeSteps.set(msg.id, step);
    this.recordStep(turn, step, previousStep);
    this.updateClaudeClosure(turn, msg.id, billed, msg.stop_reason);
    const prior = this.claudeTimings.get(msg.id);
    if (!billed) {
      if (prior) {
        this.counters.modelMs -= prior.ms;
        this.counters.timedOutputTokens -= prior.tokens;
        this.claudeTimings.delete(msg.id);
      }
      const ttft = this.claudeTtft.get(msg.id);
      if (ttft !== undefined) {
        this.counters.ttftMs -= ttft;
        this.counters.ttftSteps--;
        this.claudeTtft.delete(msg.id);
      }
      return;
    }
    let timing = this.claudeStarts.get(msg.id);
    if (!timing) {
      let parent = typeof row.parentUuid === "string" ? row.parentUuid : null;
      let start = this.boundary;
      for (let hop = 0; parent && hop < 32; hop++) {
        const node = this.chain.get(parent);
        if (!node) break;
        if (!node.attachment) {
          start = node.at;
          break;
        }
        parent = node.parent;
      }
      const firstBlock = row.apiBlockIndex === undefined || row.apiBlockIndex === 0;
      const duration = count(row.thinkingDurationMs);
      const first =
        firstBlock && content[0]?.type === "thinking" && duration > 0 ? at - duration : null;
      timing = { start, first };
      this.claudeStarts.set(msg.id, timing);
    }
    const ms = at - timing.start;
    if (Number.isFinite(ms) && ms > 0) {
      this.counters.modelMs += ms - (prior?.ms ?? 0);
      this.counters.timedOutputTokens += u.output - (prior?.tokens ?? 0);
      this.claudeTimings.set(msg.id, { tokens: u.output, ms });
    }
    const first = timing.first === null ? NaN : timing.first - timing.start;
    if (
      typeof msg.stop_reason === "string" &&
      !this.claudeTtft.has(msg.id) &&
      ms >= 100 &&
      ms <= 3_600_000 &&
      first > 0 &&
      first <= ms
    ) {
      this.claudeTtft.set(msg.id, first);
      this.counters.ttftMs += first;
      this.counters.ttftSteps++;
    }
  }
}
