import { useCallback, useMemo, useState } from "react";
import { useRpc, useTranslation, type PluginButtonContentProps } from "@getpaseo/plugin/client";
import { FlatList, Icon } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import { formatUsd } from "../shared/pricing";
import { formatDuration, formatTokens, readStats, type TurnUsage } from "../shared/stats";
import { peekCachedStats, readCachedStats } from "./cache";
import { useHostSync } from "./host-sync";
import { messages } from "./messages";
import { TurnUsageCard } from "./turn-usage-row";
import { buildSessionActivityRows, buildSessionUsageModel } from "./view-models";

const turnKeyExtractor = (turn: TurnUsage) => `${turn.turnNumber}-${turn.turnId ?? ""}`;

function StatsPopover(props: PluginButtonContentProps & { kind: "activity" | "usage" }) {
  useHostSync(props.theme);
  const rpc = useRpc(readStats);
  const { t, locale } = useTranslation(messages);
  const [tab, setTab] = useState<"session" | "turns">("session");
  const agentId = props.context === "agent" ? props.agentId : null;
  const query = useQuery({
    queryKey: ["harness-stats", agentId],
    queryFn: () => readCachedStats(agentId!, rpc),
    enabled: agentId !== null,
    initialData: () => (agentId ? peekCachedStats(agentId) : undefined),
    refetchInterval: 2000,
  });
  const stats = query.data;
  const { colors } = props.theme;
  const status = query.isError
    ? t("error")
    : !stats
      ? t("loading")
      : stats.source !== "session"
        ? t(stats.source)
        : null;
  const activity = props.kind === "activity";
  const hasTurns = Boolean(!activity && stats && !status && stats.turnUsages.length > 0);
  const activeTab = hasTurns ? tab : "session";
  const latestTurn = hasTurns && stats ? stats.turnUsages[stats.turnUsages.length - 1] : null;
  const orderedTurns = useMemo(
    () => (hasTurns && stats ? [...stats.turnUsages].reverse() : []),
    [hasTurns, stats],
  );

  const activityRows = useMemo(
    () =>
      stats && activity
        ? buildSessionActivityRows(stats, {
            modelTime: t("modelTime"),
            toolTime: t("toolTime"),
            ttft: t("ttft"),
            speed: t("speed"),
            duration: (ms) => formatDuration(ms, locale),
          })
        : [],
    [stats, activity, t, locale],
  );

  const usageModel = useMemo(
    () =>
      stats && !activity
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
    [stats, activity, t],
  );

  const usageCost = !activity && stats && !status ? usageModel?.cost : undefined;

  const renderTurn = useCallback(
    ({ item }: { item: TurnUsage }) => (
      <TurnUsageCard turn={item} theme={props.theme} variant="popover" />
    ),
    [props.theme],
  );

  return (
    <View
      style={{ padding: props.layout.compact ? 16 : 20, gap: 16, backgroundColor: colors.surface1 }}
    >
      <View
        style={{
          gap: usageCost ? 4 : 0,
          paddingBottom: 16,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        }}
      >
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
          <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "600" }}>
            {t(activity ? "title" : "tokenTitle")}
          </Text>
          {stats && !status && (
            <Text
              style={{
                color: colors.foreground,
                fontSize: 14,
                fontWeight: "600",
                fontVariant: ["tabular-nums"],
              }}
            >
              {activity
                ? t("counts", { turns: stats.turns, steps: stats.steps })
                : usageCost
                  ? usageCost.detailUsd
                  : usageModel?.exactTotalText}
            </Text>
          )}
        </View>
        {stats && usageCost && usageModel && (
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "baseline",
              gap: 12,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}>
              {usageCost.hint}
            </Text>
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: 12,
                fontVariant: ["tabular-nums"],
              }}
            >
              {usageModel.exactTotalText}
            </Text>
          </View>
        )}
      </View>
      {hasTurns && stats && (
        <View
          accessibilityRole="tablist"
          style={{
            flexDirection: "row",
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 10,
            padding: 3,
            gap: 4,
          }}
        >
          {(
            [
              ["session", t("popoverSessionTab")],
              ["turns", t("popoverTurnsTab", { count: stats.turnUsages.length })],
            ] as const
          ).map(([key, label]) => {
            const selected = activeTab === key;
            return (
              <Pressable
                key={key}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                onPress={() => setTab(key)}
                style={{
                  flex: 1,
                  paddingVertical: 6,
                  paddingHorizontal: 10,
                  borderRadius: 7,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: selected ? colors.surface2 : "transparent",
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    color: selected ? colors.foreground : colors.foregroundMuted,
                    fontSize: 13,
                    fontWeight: selected ? "600" : "500",
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      )}
      {status ? (
        <Text accessibilityRole="alert" style={{ color: colors.foregroundMuted }}>
          {status}
        </Text>
      ) : activeTab === "turns" ? (
        <FlatList
          data={orderedTurns}
          keyExtractor={turnKeyExtractor}
          renderItem={renderTurn}
          style={{ maxHeight: props.layout.compact ? 360 : 420 }}
          contentContainerStyle={{ gap: 12 }}
        />
      ) : activity ? (
        activityRows.map(({ label, value }) => (
          <View
            key={label}
            style={{ flexDirection: "row", justifyContent: "space-between", gap: 16 }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: 14, flexShrink: 1 }}>
              {label}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 14 }}>{value}</Text>
          </View>
        ))
      ) : usageModel && usageCost ? (
        <>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "baseline",
              gap: 16,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: 14, flexShrink: 1 }}>
              {t("cacheLabel")}
            </Text>
            <Text
              style={{
                color: colors.foreground,
                fontSize: 14,
                fontVariant: ["tabular-nums"],
              }}
            >
              {usageModel.cacheHitText}
            </Text>
          </View>
          {usageModel.rows.map((row) => (
            <View
              key={row.label}
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "flex-start",
                gap: 16,
              }}
            >
              <View style={{ flexShrink: 1, gap: 2 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: 14 }}>{row.label}</Text>
                {row.rateFormatted !== undefined && (
                  <Text
                    style={{
                      color: colors.foregroundMuted,
                      fontSize: 11,
                      opacity: 0.78,
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {row.rateFormatted}
                  </Text>
                )}
              </View>
              <View style={{ alignItems: "flex-end", gap: 2 }}>
                <Text
                  style={{
                    color: colors.foreground,
                    fontSize: 14,
                    fontWeight: "500",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {row.usdFormatted}
                </Text>
                <Text
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: 12,
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {row.tokens}
                </Text>
              </View>
            </View>
          ))}
        </>
      ) : usageModel ? (
        <>
          <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 16 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 14, flexShrink: 1 }}>
              {t("cacheLabel")}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 14 }}>
              {usageModel.cacheHitText}
            </Text>
          </View>
          {usageModel.rows.map((row) => (
            <View
              key={row.label}
              style={{ flexDirection: "row", justifyContent: "space-between", gap: 16 }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: 14, flexShrink: 1 }}>
                {row.label}
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 14 }}>{row.tokens}</Text>
            </View>
          ))}
        </>
      ) : null}
      {activeTab === "session" && latestTurn && (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: colors.border,
            paddingTop: 10,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${t("popoverLatestTurn", { turn: latestTurn.turnNumber })} · ${t("popoverViewTurns")}`}
            onPress={() => setTab("turns")}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              paddingVertical: 6,
              paddingHorizontal: 8,
              marginHorizontal: -8,
              borderRadius: 8,
              backgroundColor: pressed ? colors.surface2 : "transparent",
            })}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: 13, flexShrink: 1 }}>
              {t("popoverLatestTurn", { turn: latestTurn.turnNumber })}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
              <Text
                style={{
                  color: colors.foreground,
                  fontSize: 13,
                  fontWeight: "500",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {`${formatTokens(latestTurn.totalTokens)} tok${
                  latestTurn.cost ? ` · ${formatUsd(latestTurn.cost.totalUsd, "compact")}` : ""
                }`}
              </Text>
              <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
            </View>
          </Pressable>
        </View>
      )}
    </View>
  );
}

export const ActivityPopover = (props: PluginButtonContentProps) => (
  <StatsPopover {...props} kind="activity" />
);
export const UsagePopover = (props: PluginButtonContentProps) => (
  <StatsPopover {...props} kind="usage" />
);
