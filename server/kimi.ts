import { aggregateSessionCost } from "../shared/pricing";
import { emptyStats, type Stats, type TurnUsage } from "../shared/stats";

function sum(parts: Array<number | null>): number | null {
  let total = 0;
  for (const part of parts) {
    if (part === null) continue;
    total += part;
  }
  return total;
}

function orderedTurns(parts: readonly TurnUsage[]): TurnUsage[] {
  return [...parts]
    .sort((a, b) => (a.startedAtMs ?? a.completedAtMs ?? 0) - (b.startedAtMs ?? b.completedAtMs ?? 0))
    .map((turn, index) => ({ ...turn, turnNumber: index + 1 }));
}

/** Combines the per-agent logs that belong to one Kimi session. */
export function mergeKimiStats(parts: readonly Stats[]): Stats {
  const live = parts.filter(({ source }) => source === "session");
  if (live.length === 0) return emptyStats("kimi", "unavailable");
  const turns = orderedTurns(live.flatMap(({ turnUsages }) => turnUsages));
  const cost = aggregateSessionCost(turns);
  return {
    provider: "kimi",
    source: "session",
    turns: live.reduce((total, part) => total + part.turns, 0),
    steps: live.reduce((total, part) => total + part.steps, 0),
    inputTokens: live.reduce((total, part) => total + part.inputTokens, 0),
    cachedTokens: live.reduce((total, part) => total + part.cachedTokens, 0),
    cacheWriteTokens: live.reduce((total, part) => total + part.cacheWriteTokens, 0),
    outputTokens: live.reduce((total, part) => total + part.outputTokens, 0),
    timedOutputTokens: live.reduce((total, part) => total + part.timedOutputTokens, 0),
    modelMs: sum(live.map(({ modelMs }) => modelMs)),
    toolMs: sum(live.map(({ toolMs }) => toolMs)),
    ttftMs: live.reduce((total, part) => total + part.ttftMs, 0),
    ttftSteps: live.reduce((total, part) => total + part.ttftSteps, 0),
    turnUsages: turns,
    ...(cost && { cost }),
    speedKind: "estimated",
  };
}
