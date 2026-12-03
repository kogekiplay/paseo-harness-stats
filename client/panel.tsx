import { useCallback, useMemo } from "react";
import { useRpc, useTranslation, type PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { FlatList } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import {
  formatDuration,
  formatExactTokens,
  readStats,
  type TurnUsage,
} from "../shared/stats";
import { peekCachedStats, readCachedStats } from "./cache";
import { useHostSync } from "./host-sync";
import { messages } from "./messages";
import { TurnUsageCard } from "./turn-usage-row";
import { buildSessionActivityRows, buildSessionUsageModel } from "./view-models";

interface PanelSummaryRow {
  label: string;
  value: string;
  sublabel?: string;
}

const turnKeyExtractor = (turn: TurnUsage) => `${turn.turnNumber}-${turn.turnId ?? ""}`;

export function StatsPanel({ agentId, params, theme, layout }: PluginAgentPanelProps) {
  useHostSync(theme);
  const rpc = useRpc(readStats);
  const { t, locale } = useTranslation(messages);
  const targetAgentId = params?.agentId ?? agentId;
  const query = useQuery({
    queryKey: ["harness-stats", targetAgentId],
    queryFn: () => readCachedStats(targetAgentId, rpc),
    initialData: () => peekCachedStats(targetAgentId),
    refetchInterval: 2000,
  });
  const text = { color: theme.colors.foreground, fontSize: 14 };
  const muted = { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 20 };
  const stats = query.data;
  const status = query.isError
    ? t("error")
    : !stats
      ? t("loading")
      : stats.source !== "session"
        ? t(stats.source)
        : null;

  const usageModel = useMemo(
    () =>
      stats
        ? buildSessionUsageModel(stats, {
            cache: (percent) => t("cache", { percent }),
            cacheLabel: t("cacheLabel"),
            uncached: t("uncached"),
            cacheRead: t("cacheRead"),
            cacheWrite: t("cacheWrite"),
            output: t("output"),
            costOfficialHint: t("costOfficialHint"),
            costPartialHint: t("costPartialHint"),
          })
        : null,
    [stats, t],
  );

  const activityRows = useMemo(
    () =>
      stats
        ? buildSessionActivityRows(stats, {
            modelTime: t("modelTime"),
            toolTime: t("toolTime"),
            ttft: t("ttft"),
            speed: t("speed"),
            duration: (ms) => formatDuration(ms, locale),
          })
        : [],
    [stats, t, locale],
  );

  const summaryRows: PanelSummaryRow[] =
    stats && usageModel
      ? [
          { label: t("total"), value: usageModel.exactTotalText },
          ...(usageModel.cost
            ? [
                {
                  label: t("costLabel"),
                  value: usageModel.cost.detailUsd,
                  sublabel: usageModel.cost.hint,
                },
              ]
            : []),
          { label: t("input"), value: formatExactTokens(stats.inputTokens) },
          { label: t("cacheRead"), value: formatExactTokens(stats.cachedTokens) },
          { label: t("cacheWrite"), value: formatExactTokens(stats.cacheWriteTokens) },
          { label: t("output"), value: formatExactTokens(stats.outputTokens) },
          { label: t("cache", { percent: usageModel.cacheHit ?? "—" }), value: "" },
          ...activityRows.map(({ label, value }) => ({ label, value })),
        ]
      : [];

  const orderedTurns = useMemo(
    () => (stats && !status ? [...stats.turnUsages].reverse() : []),
    [stats, status],
  );

  const renderTurn = useCallback(
    ({ item }: { item: TurnUsage }) => <TurnUsageCard turn={item} theme={theme} variant="panel" />,
    [theme],
  );

  const header = (
    <View style={{ gap: 20, marginBottom: orderedTurns.length > 0 ? 12 : 0 }}>
      <Text style={{ ...text, fontSize: 20, fontWeight: "600" }}>{t("title")}</Text>
      {status ? (
        <Text accessibilityRole="alert" style={muted}>
          {status}
        </Text>
      ) : (
        stats && (
          <>
            <Text style={{ ...text, fontSize: 18 }}>
              {t("counts", { turns: stats.turns, steps: stats.steps })}
            </Text>
            <Text style={muted}>{t("scope")}</Text>
            {summaryRows.map(({ label, value, sublabel }) => (
              <View
                key={label}
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: sublabel ? "flex-start" : "baseline",
                  gap: 16,
                  paddingVertical: 10,
                  borderBottomWidth: 1,
                  borderBottomColor: theme.colors.border,
                }}
              >
                <View style={{ flexShrink: 1, gap: 2 }}>
                  <Text style={muted}>{label}</Text>
                  {sublabel ? (
                    <Text style={{ ...muted, fontSize: 12, lineHeight: 16, opacity: 0.85 }}>
                      {sublabel}
                    </Text>
                  ) : null}
                </View>
                <Text
                  style={{
                    ...text,
                    fontVariant: ["tabular-nums"],
                    ...(sublabel ? { fontWeight: "600" as const } : {}),
                  }}
                >
                  {value}
                </Text>
              </View>
            ))}
            {orderedTurns.length > 0 && (
              <Text style={{ ...text, fontSize: 16, fontWeight: "600", marginTop: 4 }}>
                {t("turnUsageSection")}
              </Text>
            )}
          </>
        )
      )}
    </View>
  );

  return (
    <FlatList
      data={orderedTurns}
      keyExtractor={turnKeyExtractor}
      renderItem={renderTurn}
      ListHeaderComponent={header}
      contentContainerStyle={{ padding: layout.compact ? 16 : 24, gap: 12 }}
    />
  );
}
