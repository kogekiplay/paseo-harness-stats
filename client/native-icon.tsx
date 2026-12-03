import { useEffect } from "react";
import { useRpc, useTranslation, type PluginButtonIconProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { readStats, type Stats } from "../shared/stats";
import { peekCachedStats, readCachedStats } from "./cache";
import { messages } from "./messages";

/** The host mounts button icons only for the visible composer, which bounds polling. */
export function statIcon(
  kind: "activity" | "usage",
  onStats?: (stats: Stats) => void,
  peek?: () => Stats | undefined,
) {
  const iconName = kind === "activity" ? "Gauge" : "Database";
  if (!onStats) {
    return function StaticStatIcon(props: PluginButtonIconProps) {
      return <Icon name={iconName} size={props.size} color={props.color} />;
    };
  }
  return function NativeStatIcon(props: PluginButtonIconProps) {
    const rpc = useRpc(readStats);
    const { locale } = useTranslation(messages);
    const agentId = props.context === "agent" ? props.agentId : null;
    const query = useQuery({
      queryKey: ["harness-stats", agentId],
      queryFn: () => readCachedStats(agentId!, rpc),
      enabled: agentId !== null,
      initialData: () => peek?.() ?? (agentId ? peekCachedStats(agentId) : undefined),
      refetchInterval: 2000,
    });
    useEffect(() => {
      if (query.data) onStats(query.data);
    }, [query.data, locale]);
    return <Icon name={iconName} size={props.size} color={props.color} />;
  };
}
