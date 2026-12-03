import { formatRatePerMillion, formatUsd } from "../shared/pricing";
import {
  averageTtft,
  cachePercent,
  formatDuration,
  formatExactTokens,
  formatTokens,
  speed,
  totalTokens,
  turnCachePercent,
  type Stats,
  type TurnUsage,
} from "../shared/stats";

export interface KeyValueRow {
  label: string;
  value: string;
}

export interface UsageBreakdownRow {
  label: string;
  tokens: string;
  suffix?: string;
  usd?: number;
  usdFormatted?: string;
  rate?: number;
  rateFormatted?: string;
}

export interface CostSummaryModel {
  totalUsd: number;
  compactUsd: string;
  detailUsd: string;
  complete: boolean;
  hint: string;
  partialHint?: string;
}

export interface SessionActivityCopy {
  modelTime: string;
  toolTime: string;
  ttft: string;
  speed: string;
  duration?(ms: number | null): string;
}

export interface SessionUsageCopy {
  cache(percent: string): string;
  cacheLabel: string;
  uncached: string;
  cacheRead: string;
  cacheWrite: string;
  output: string;
  costOfficialHint?: string;
  costPartialHint?: string;
}

export interface SessionUsageModel {
  totalTokens: number;
  exactTotalText: string;
  compactTotalText: string;
  cacheHit: string | null;
  cacheHitText: string;
  uncachedTokens: number;
  cost?: CostSummaryModel;
  rows: UsageBreakdownRow[];
  desktopLabel: string;
  desktopTitle: string;
  mobileLabel: string;
}

export interface TurnBreakdownCopy {
  turnTitle?: string;
  turnConsumed?(total: string): string;
  turnModel?: string;
  turnCacheHit?: string;
  turnInput?: string;
  turnCacheRead?: string;
  turnCacheWrite?: string;
  turnOutput?: string;
  turnReasoning?(tokens: string): string;
  costOfficialHint?: string;
  costPartialHint?: string;
  cacheLabel?: string;
  uncached?: string;
  cacheRead?: string;
  cacheWrite?: string;
  output?: string;
}

export interface TurnBreakdownModel {
  title: string;
  exactTotalText: string;
  compactTotalText: string;
  triggerText: string;
  buttonTitle: string;
  cardSummaryText: string;
  cost?: CostSummaryModel;
  metaRows: KeyValueRow[];
  rows: UsageBreakdownRow[];
}

export interface MobilePillCopy {
  counts(turns: number | string, steps: number | string): string;
}

export interface MobilePillLabels {
  activity: string;
  usage: string;
}

function resolveCostHint(
  complete: boolean,
  officialHint?: string,
  partialHint?: string,
): { hint: string; partialHint?: string } {
  const official = officialHint ?? "Official API pricing";
  const partial = partialHint ?? "Official API pricing (partial)";
  return complete ? { hint: official } : { hint: partial, partialHint: partial };
}

function formatMobileUsageLabel(stats: Stats, cacheHit: string | null): string {
  const totalText = `${formatTokens(totalTokens(stats))} tok`;
  if (stats.cost) {
    return `${totalText} · ${formatUsd(stats.cost.totalUsd, "compact")}`;
  }
  return cacheHit === null ? totalText : `${totalText} · ${cacheHit}%`;
}

export function buildSessionActivityRows(stats: Stats, copy: SessionActivityCopy): KeyValueRow[] {
  const formatMs = copy.duration ?? formatDuration;
  const ttft = averageTtft(stats);
  const tps = speed(stats);
  return [
    { label: copy.modelTime, value: formatMs(stats.modelMs) },
    { label: copy.toolTime, value: formatMs(stats.toolMs) },
    { label: copy.ttft, value: ttft === null ? "—" : formatMs(ttft) },
    { label: copy.speed, value: tps === null ? "—" : `${Math.round(tps)} tok/s` },
  ];
}

export function buildSessionUsageModel(stats: Stats, copy: SessionUsageCopy): SessionUsageModel {
  const total = totalTokens(stats);
  const exactTotalText = `${formatExactTokens(total)} tok`;
  const compactTotalText = `${formatTokens(total)} tok`;
  const cacheHit = cachePercent(stats);
  const cacheHitText = cacheHit === null ? "—" : `${cacheHit}%`;
  const uncachedTokens = Math.max(0, stats.inputTokens - stats.cachedTokens - stats.cacheWriteTokens);
  const usageCost = stats.cost;

  const cost: CostSummaryModel | undefined = usageCost
    ? {
        totalUsd: usageCost.totalUsd,
        compactUsd: formatUsd(usageCost.totalUsd, "compact"),
        detailUsd: formatUsd(usageCost.totalUsd, "detail"),
        complete: usageCost.complete,
        ...resolveCostHint(usageCost.complete, copy.costOfficialHint, copy.costPartialHint),
      }
    : undefined;

  const makeRow = (
    label: string,
    tokenCount: number,
    usd?: number,
    rate?: number,
  ): UsageBreakdownRow => ({
    label,
    tokens: `${formatExactTokens(tokenCount)} tok`,
    ...(usd !== undefined ? { usd, usdFormatted: formatUsd(usd, "detail") } : {}),
    ...(rate !== undefined ? { rate, rateFormatted: formatRatePerMillion(rate) } : {}),
  });

  const rows: UsageBreakdownRow[] = [
    makeRow(
      copy.uncached,
      uncachedTokens,
      usageCost?.uncachedInputUsd,
      usageCost?.ratesPerMillion?.uncachedInput,
    ),
    makeRow(
      copy.cacheRead,
      stats.cachedTokens,
      usageCost?.cachedInputUsd,
      usageCost?.ratesPerMillion?.cachedInput,
    ),
    ...(stats.cacheWriteTokens > 0
      ? [
          makeRow(
            copy.cacheWrite,
            stats.cacheWriteTokens,
            usageCost?.cacheWriteUsd,
            usageCost?.ratesPerMillion?.cacheWrite,
          ),
        ]
      : []),
    makeRow(
      copy.output,
      stats.outputTokens,
      usageCost?.outputUsd,
      usageCost?.ratesPerMillion?.output,
    ),
  ];

  const desktopLabel =
    compactTotalText +
    (cacheHit === null ? "" : ` · ${copy.cache(cacheHit)}`) +
    (cost ? ` · ${cost.compactUsd}` : "");
  const desktopDetail = exactTotalText + (cost ? ` · ${cost.detailUsd}` : "");
  const desktopTitle = `${desktopLabel}\n${desktopDetail}`;
  const mobileLabel = formatMobileUsageLabel(stats, cacheHit);

  return {
    totalTokens: total,
    exactTotalText,
    compactTotalText,
    cacheHit,
    cacheHitText,
    uncachedTokens,
    ...(cost ? { cost } : {}),
    rows,
    desktopLabel,
    desktopTitle,
    mobileLabel,
  };
}

export function buildTurnBreakdownModel(
  turn: TurnUsage,
  copy: TurnBreakdownCopy = {},
): TurnBreakdownModel {
  const title = copy.turnTitle ?? "Turn usage";
  const exactTotalText = `${formatExactTokens(turn.totalTokens)} tok`;
  const compactTotalText = `${formatTokens(turn.totalTokens)} tok`;
  const baseTriggerText = copy.turnConsumed
    ? copy.turnConsumed(compactTotalText)
    : `Usage ${compactTotalText}`;
  const turnCost = turn.cost;

  const cost: CostSummaryModel | undefined = turnCost
    ? {
        totalUsd: turnCost.totalUsd,
        compactUsd: formatUsd(turnCost.totalUsd, "compact"),
        detailUsd: formatUsd(turnCost.totalUsd, "detail"),
        complete: turnCost.complete,
        ...resolveCostHint(turnCost.complete, copy.costOfficialHint, copy.costPartialHint),
      }
    : undefined;

  const triggerText = cost ? `${baseTriggerText} · ${cost.compactUsd}` : baseTriggerText;
  const buttonTitle = cost
    ? `${triggerText}\n${exactTotalText} · ${cost.detailUsd}`
    : `${triggerText}\n${exactTotalText}`;
  const cardSummaryText = cost ? `${exactTotalText} · ${cost.detailUsd}` : exactTotalText;

  const metaRows: KeyValueRow[] = [];
  if (turn.routes.length > 0) {
    metaRows.push({
      label: copy.turnModel ?? "Provider / model",
      value: turn.routes.map((route) => `${route.provider}/${route.model}`).join(", "),
    });
  }
  const hit = turnCachePercent(turn);
  if (hit !== null) {
    metaRows.push({
      label: copy.turnCacheHit ?? copy.cacheLabel ?? "Cache hit",
      value: `${hit}%`,
    });
  }

  const makeRow = (
    label: string,
    tokenCount: number,
    usd?: number,
    rate?: number,
    suffix?: string,
  ): UsageBreakdownRow => ({
    label,
    tokens: `${formatExactTokens(tokenCount)} tok`,
    ...(suffix ? { suffix } : {}),
    ...(usd !== undefined ? { usd, usdFormatted: formatUsd(usd, "detail") } : {}),
    ...(rate !== undefined ? { rate, rateFormatted: formatRatePerMillion(rate) } : {}),
  });

  const reasoningSuffix =
    turn.reasoningTokens !== undefined && turn.reasoningTokens > 0
      ? (copy.turnReasoning ?? ((tokens: string) => ` (${tokens} reasoning)`))(
          `${formatExactTokens(turn.reasoningTokens)} tok`,
        )
      : undefined;

  const rows: UsageBreakdownRow[] = [
    makeRow(
      copy.turnInput ?? copy.uncached ?? "Uncached input",
      turn.uncachedInputTokens,
      turnCost?.uncachedInputUsd,
      turnCost?.ratesPerMillion?.uncachedInput,
    ),
    ...(turn.cachedTokens !== undefined
      ? [
          makeRow(
            copy.turnCacheRead ?? copy.cacheRead ?? "Cached input",
            turn.cachedTokens,
            turnCost?.cachedInputUsd,
            turnCost?.ratesPerMillion?.cachedInput,
          ),
        ]
      : []),
    ...(turn.cacheWriteTokens !== undefined && turn.cacheWriteTokens > 0
      ? [
          makeRow(
            copy.turnCacheWrite ?? copy.cacheWrite ?? "Cache write",
            turn.cacheWriteTokens,
            turnCost?.cacheWriteUsd,
            turnCost?.ratesPerMillion?.cacheWrite,
          ),
        ]
      : []),
    makeRow(
      copy.turnOutput ?? copy.output ?? "Output",
      turn.outputTokens,
      turnCost?.outputUsd,
      turnCost?.ratesPerMillion?.output,
      reasoningSuffix,
    ),
  ];

  return {
    title,
    exactTotalText,
    compactTotalText,
    triggerText,
    buttonTitle,
    cardSummaryText,
    ...(cost ? { cost } : {}),
    metaRows,
    rows,
  };
}

export function buildMobilePillLabels(stats: Stats, copy: MobilePillCopy): MobilePillLabels {
  const cacheHit = cachePercent(stats);
  return {
    activity: copy.counts(stats.turns, stats.steps),
    usage: formatMobileUsageLabel(stats, cacheHit),
  };
}
