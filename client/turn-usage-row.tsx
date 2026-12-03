import { memo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import type { TurnUsage } from "../shared/stats";
import type { TurnUsageRowData } from "../shared/turn-usage-row";
import { useHostSync } from "./host-sync";
import { messages } from "./messages";
import { getPreferences } from "./preferences";
import { buildTurnBreakdownModel, type TurnBreakdownCopy } from "./view-models";

function useTurnBreakdownCopy(): TurnBreakdownCopy {
  const { t } = useTranslation(messages);
  return {
    turnTitle: t("turnUsageTitle"),
    turnConsumed: (total) => t("turnUsageConsumed", { total }),
    turnModel: t("turnUsageModel"),
    turnCacheHit: t("turnUsageCacheHit"),
    turnInput: t("turnUsageInput"),
    turnCacheRead: t("turnUsageCacheRead"),
    turnCacheWrite: t("turnUsageCacheWrite"),
    turnOutput: t("turnUsageOutput"),
    turnReasoning: (tokens) => t("turnUsageReasoning", { tokens }),
    costOfficialHint: t("costOfficialHint"),
    costPartialHint: t("costPartialHint"),
  };
}

export function TurnUsageBreakdown({ turn, theme }: { turn: TurnUsage; theme: PluginTheme }) {
  const copy = useTurnBreakdownCopy();
  const model = buildTurnBreakdownModel(turn, copy);
  const { colors } = theme;
  const hasCost = Boolean(model.cost);

  return (
    <>
      {model.metaRows.map(({ label, value }) => (
        <View
          key={label}
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "baseline",
            gap: 16,
          }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: 13, flexShrink: 0 }}>
            {label}
          </Text>
          <Text
            style={{
              color: colors.foreground,
              fontSize: 13,
              flexShrink: 1,
              textAlign: "right",
              fontVariant: ["tabular-nums"],
            }}
          >
            {value}
          </Text>
        </View>
      ))}
      {model.rows.map(({ label, tokens, suffix, usdFormatted, rateFormatted }) =>
        hasCost && usdFormatted !== undefined ? (
          <View
            key={label}
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "flex-start",
              gap: 16,
            }}
          >
            <View style={{ flexShrink: 1, gap: 2 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{label}</Text>
              {rateFormatted !== undefined && (
                <Text
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: 11,
                    opacity: 0.78,
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {rateFormatted}
                </Text>
              )}
            </View>
            <View style={{ alignItems: "flex-end", gap: 2, flexShrink: 1 }}>
              <Text
                style={{
                  color: colors.foreground,
                  fontSize: 13,
                  fontWeight: "500",
                  textAlign: "right",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {usdFormatted}
              </Text>
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: 12,
                  textAlign: "right",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {tokens}
                {suffix ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: 12, opacity: 0.78 }}>
                    {suffix}
                  </Text>
                ) : null}
              </Text>
            </View>
          </View>
        ) : (
          <View
            key={label}
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "baseline",
              gap: 16,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{label}</Text>
            <Text
              style={{
                color: colors.foreground,
                fontSize: 13,
                flexShrink: 1,
                textAlign: "right",
                fontVariant: ["tabular-nums"],
              }}
            >
              {tokens}
              {suffix ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{suffix}</Text>
              ) : null}
            </Text>
          </View>
        ),
      )}
    </>
  );
}

export const TurnUsageCard = memo(function TurnUsageCard({
  turn,
  theme,
  variant = "panel",
}: {
  turn: TurnUsage;
  theme: PluginTheme;
  variant?: "panel" | "popover";
}) {
  const { t } = useTranslation(messages);
  const copy = useTurnBreakdownCopy();
  const model = buildTurnBreakdownModel(turn, copy);
  const { colors } = theme;
  const isPopover = variant === "popover";

  return (
    <View
      style={{
        backgroundColor: isPopover ? colors.surface0 : colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 12,
        padding: isPopover ? 12 : 14,
        gap: 10,
      }}
    >
      <View
        style={{
          gap: 4,
          paddingBottom: 10,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "baseline",
            gap: 12,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>
            {t("turnUsageItem", { turn: turn.turnNumber })}
          </Text>
          <Text
            style={{
              color: colors.foreground,
              fontSize: isPopover ? 13 : 14,
              fontWeight: "600",
              flexShrink: 1,
              textAlign: "right",
              fontVariant: ["tabular-nums"],
            }}
          >
            {model.cardSummaryText}
          </Text>
        </View>
        {model.cost?.partialHint && (
          <Text style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}>
            {model.cost.partialHint}
          </Text>
        )}
      </View>
      <TurnUsageBreakdown turn={turn} theme={theme} />
    </View>
  );
});

export function TurnUsageRow({ item, theme, layout }: PluginTimelineItemProps<TurnUsageRowData>) {
  const [open, setOpen] = useState(false);
  const settings = useHostSync(theme);
  const { t } = useTranslation(messages);
  const copy = useTurnBreakdownCopy();

  if (layout.platform === "web") return null;

  const turnUsageEnabled =
    settings.status === "ready"
      ? settings.values.turnUsageEnabled
      : getPreferences().turnUsageEnabled;
  if (!turnUsageEnabled) return null;

  const turn = item.data.turn;
  if (turn.totalTokens <= 0) return null;

  const { colors } = theme;
  const model = buildTurnBreakdownModel(turn, copy);
  const turnCost = model.cost;

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${model.title}: ${model.triggerText}`}
        onPress={() => setOpen(true)}
        style={({ pressed }) => ({
          alignSelf: "flex-start",
          height: 28,
          borderRadius: 14,
          paddingHorizontal: 10,
          backgroundColor: pressed ? colors.surface2 : colors.surface1,
          borderWidth: 1,
          borderColor: colors.border,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          marginTop: 4,
        })}
      >
        <Icon name="Database" size={13} color={colors.foregroundMuted} />
        <Text
          numberOfLines={1}
          style={{
            color: colors.foregroundMuted,
            fontSize: 12,
            fontWeight: "500",
            fontVariant: ["tabular-nums"],
          }}
        >
          {model.triggerText}
        </Text>
        <Icon name="ChevronRight" size={12} color={colors.foregroundMuted} />
      </Pressable>
      <Modal
        title={model.title}
        icon={<Icon name="Database" size={16} color={colors.foreground} />}
        open={open}
        onOpenChange={setOpen}
      >
        <Modal.Content>
          <View
            style={{
              gap: turnCost ? 4 : 0,
              paddingBottom: 14,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "baseline",
                gap: 12,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "600" }}>
                {t("turnUsageItem", { turn: turn.turnNumber })}
              </Text>
              <Text
                style={{
                  color: colors.foreground,
                  fontSize: turnCost ? 16 : 15,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {turnCost ? turnCost.detailUsd : model.exactTotalText}
              </Text>
            </View>
            {turnCost && (
              <View
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "baseline",
                  gap: 12,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}>
                  {turnCost.hint}
                </Text>
                <Text
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: 12,
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {model.exactTotalText}
                </Text>
              </View>
            )}
          </View>
          <View style={{ gap: 14 }}>
            <TurnUsageBreakdown turn={turn} theme={theme} />
          </View>
        </Modal.Content>
      </Modal>
    </>
  );
}
