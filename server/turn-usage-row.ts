import type { PluginHookContext, PluginHookEvents, PluginSettings } from "@getpaseo/plugin/server";
import { setTimeout } from "node:timers/promises";
import type { valuesSchema } from "../shared/preferences";
import type { Stats, TurnUsage } from "../shared/stats";
import {
  TURN_USAGE_ROW_KIND,
  TURN_USAGE_ROW_VERSION,
  turnUsageRowSchema,
} from "../shared/turn-usage-row";
import { isTurnClosed } from "./turn-closure";

// React Native's ambient AbortSignal declaration omits Node's static any method.
declare const AbortSignal: {
  any(signals: AbortSignal[]): AbortSignal;
};

type PaseoApi = PluginHookContext["paseo"];
type TurnBaseline = Pick<TurnUsage, "turnNumber" | "turnId" | "steps" | "totalTokens" | "completedAtMs">;
type Baseline =
  | { baselineState: "pending" | "failed" | "empty" }
  | { baselineState: "ready"; turn: TurnBaseline };

interface TurnStart {
  sequence: number;
  controller: AbortController;
  turnStartedAt?: number;
  turnId?: string | null;
  baseline: Baseline;
  inFlight?: boolean;
  published?: boolean;
}

interface PublishedTurn {
  agentId: string;
  providerTurnId?: string;
  hookTurnId: string | null;
}

interface TurnUsagePublisherOptions {
  settings: PluginSettings<typeof valuesSchema>;
  readStats: (agentId: string, paseo: PaseoApi) => Promise<Stats | null>;
  retryDelaysMs?: readonly number[];
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function selectTurn(
  stats: Stats | null,
  turnId: string | null,
  turnStartedAt: number,
  baseline: Baseline,
): TurnUsage | undefined {
  if (stats?.source !== "session") return;

  if (turnId) {
    const exact = stats.turnUsages.find((turn) => turn.turnId === turnId && turn.totalTokens > 0);
    if (exact) return exact;
  }

  const latest = stats.turnUsages.at(-1);
  if (!latest || latest.totalTokens <= 0 || baseline.baselineState === "pending") return;
  if (baseline.baselineState === "failed") {
    if (latest.completedAtMs !== null && latest.completedAtMs >= turnStartedAt - 1_000) return latest;
    return;
  }
  if (baseline.baselineState === "empty") {
    if (latest.completedAtMs === null || latest.completedAtMs >= turnStartedAt - 10_000) {
      return latest;
    }
    return;
  }

  if (baseline.baselineState !== "ready") return;
  const previous = baseline.turn;
  if (latest.turnNumber > previous.turnNumber || (latest.turnId && latest.turnId !== previous.turnId)) {
    return latest;
  }

  // An unchanged baseline may still be within two seconds of a rapid follow-up.
  const changed =
    latest.steps !== previous.steps ||
    latest.totalTokens !== previous.totalTokens ||
    latest.completedAtMs !== previous.completedAtMs;
  if (changed && latest.completedAtMs !== null && latest.completedAtMs >= turnStartedAt - 2_000) {
    return latest;
  }
}

export class TurnUsagePublisher {
  private readonly retryDelaysMs: readonly number[];
  private readonly now: () => number;
  private readonly sleep: NonNullable<TurnUsagePublisherOptions["sleep"]>;
  private readonly starts = new Map<string, TurnStart>();
  private readonly publishedTurns = new Map<string, PublishedTurn>();
  private readonly inFlight = new Map<string, { agentId: string }>();
  private startSeq = 0;
  private enabled = true;
  private stopped = false;
  private settingsReady?: Promise<void>;
  private unsubscribe?: () => void | Promise<void>;

  constructor(private readonly options: TurnUsagePublisherOptions) {
    this.retryDelaysMs = options.retryDelaysMs ?? [150, 350, 700];
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms, signal) => setTimeout(ms, undefined, { signal }));
  }

  start(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return (this.settingsReady ??= this.readSettings());
  }

  private async readSettings(): Promise<void> {
    const { settings } = this.options;
    let receivedUpdate = false;
    this.unsubscribe = settings.subscribe((state) => {
      if (this.stopped || state.status !== "ready") return;
      receivedUpdate = true;
      this.enabled = state.values.turnUsageEnabled;
    });
    try {
      const state = await settings.read();
      if (!this.stopped && !receivedUpdate && state.status === "ready") {
        this.enabled = state.values.turnUsageEnabled;
      }
    } catch {
      // Keep the default or the most recent valid settings update.
    }
  }

  private async readStats(agentId: string, paseo: PaseoApi): Promise<Stats | null> {
    try {
      return await this.options.readStats(agentId, paseo);
    } catch {
      return null;
    }
  }

  private hasPublished(agentId: string, turnId: string): boolean {
    for (const [key, turn] of this.publishedTurns) {
      if (turn.agentId !== agentId || (turn.hookTurnId !== turnId && turn.providerTurnId !== turnId)) continue;
      this.publishedTurns.delete(key);
      this.publishedTurns.set(key, turn);
      return true;
    }
    return false;
  }

  async onTurnBefore(
    event: PluginHookEvents["agent.turn.before"],
    context: PluginHookContext,
  ): Promise<void> {
    if (this.stopped) return;
    const agentId = event.agent.id;
    const previous = this.starts.get(agentId);
    const turnStartedAt = this.now();
    const start: TurnStart = {
      sequence: ++this.startSeq,
      turnStartedAt,
      turnId: event.turnId,
      controller: new AbortController(),
      baseline: { baselineState: "pending" },
    };
    this.starts.set(agentId, start);
    previous?.controller.abort();

    if (!this.enabled || context.signal.aborted) {
      start.baseline = { baselineState: "failed" };
      return;
    }
    try {
      const stats = await this.options.readStats(agentId, context.paseo);
      if (start.controller.signal.aborted || context.signal.aborted) return;
      const turns = stats?.source === "session" ? stats.turnUsages : [];
      let latest = turns.at(-1);
      if (latest && latest.startedAtMs !== null && latest.startedAtMs >= turnStartedAt - 200) latest = turns.at(-2);
      start.baseline = latest
        ? { baselineState: "ready", turn: {
          turnNumber: latest.turnNumber,
          turnId: latest.turnId,
          steps: latest.steps,
          totalTokens: latest.totalTokens,
          completedAtMs: latest.completedAtMs,
        } }
        : { baselineState: "empty" };
    } catch {
      start.baseline = { baselineState: "failed" };
    }
  }

  async onTurnAfter(
    event: PluginHookEvents["agent.turn.after"],
    context: PluginHookContext,
  ): Promise<void> {
    if (event.outcome.kind !== "completed" || this.stopped || context.signal.aborted) return;
    const agentId = event.agent.id;
    const { turnId } = event;
    let start = this.starts.get(agentId);
    if (!start) {
      start = { sequence: ++this.startSeq, controller: new AbortController(), baseline: { baselineState: "empty" } };
      this.starts.set(agentId, start);
    }
    const startsBefore = start;
    const turnStartedAt = startsBefore.turnStartedAt ?? this.now();
    if (turnId && startsBefore.turnId && turnId !== startsBefore.turnId) return;

    const signal = AbortSignal.any([context.signal, startsBefore.controller.signal]);
    const canPublish = () => {
      return (
        this.enabled &&
        !this.stopped &&
        !signal.aborted &&
        this.starts.get(agentId)?.sequence === startsBefore.sequence &&
        !startsBefore.published &&
        !startsBefore.inFlight &&
        !(turnId && this.hasPublished(agentId, turnId))
      );
    };

    await this.settingsReady;
    const delays = [null, ...this.retryDelaysMs];
    for (const [attempt, delay] of delays.entries()) {
      if (!canPublish()) return;
      if (delay !== null) {
        try {
          await this.sleep(delay, signal);
        } catch {
          return;
        }
        if (!canPublish()) return;
      }

      const stats = await this.readStats(agentId, context.paseo);
      if (!canPublish()) return;
      const turn = selectTurn(stats, turnId, turnStartedAt, startsBefore.baseline);
      if (!turn) continue;
      if (isTurnClosed(turn) === false && attempt < delays.length - 1) continue;

      const id = `turn-usage-${turn.turnNumber}-${turn.turnId ?? turn.startedAtMs ?? turn.completedAtMs ?? "na"}`;
      const key = JSON.stringify([agentId, id]);
      const published = this.publishedTurns.get(key);
      if (published) {
        this.publishedTurns.delete(key);
        this.publishedTurns.set(key, published);
        return;
      }
      if (turn.turnId && this.hasPublished(agentId, turn.turnId)) return;
      if (this.inFlight.has(key)) return;
      const reservation = { agentId };
      this.inFlight.set(key, reservation);
      startsBefore.inFlight = true;

      try {
        const data = turnUsageRowSchema.parse({ turn: { ...turn, messageIds: [] } });
        await context.paseo.agents.ref(agentId).timeline.append({
          type: "plugin",
          id,
          kind: TURN_USAGE_ROW_KIND,
          version: TURN_USAGE_ROW_VERSION,
          data,
        });
        if (this.inFlight.get(key) !== reservation) return;
        this.publishedTurns.set(key, { agentId, providerTurnId: turn.turnId, hookTurnId: turnId });
        if (this.publishedTurns.size > 512) this.publishedTurns.delete(this.publishedTurns.keys().next().value!);
        if (startsBefore.turnStartedAt !== undefined) startsBefore.published = true;
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/unknown agent|not found/i.test(message)) return;
        console.error("Failed to append turn usage for agent", agentId, error);
      } finally {
        if (this.inFlight.get(key) === reservation) this.inFlight.delete(key);
        startsBefore.inFlight = false;
      }
    }
  }

  onAgentArchived(agentId: string): void {
    const start = this.starts.get(agentId);
    this.starts.delete(agentId);
    for (const [key, turn] of this.publishedTurns) if (turn.agentId === agentId) this.publishedTurns.delete(key);
    for (const [key, turn] of this.inFlight) if (turn.agentId === agentId) this.inFlight.delete(key);
    start?.controller.abort();
  }

  async dispose(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const start of this.starts.values()) start.controller.abort();
    this.starts.clear();
    this.publishedTurns.clear();
    this.inFlight.clear();
    const unsubscribe = this.unsubscribe;
    this.unsubscribe = undefined;
    await unsubscribe?.();
  }
}
