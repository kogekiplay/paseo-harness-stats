import type {
  PluginButtonRegistration,
  PluginClientContext,
  PluginComposerPillContribution,
  PluginText,
} from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import { StatsPanel } from "./client/panel";
import { installFooter } from "./client/web";
import { messages } from "./client/messages";
import { formatDuration, readStats, type Stats } from "./shared/stats";
import {
  TURN_USAGE_ROW_KIND,
  TURN_USAGE_ROW_VERSION,
  turnUsageRowSchema,
} from "./shared/turn-usage-row";
import { ActivityPopover, UsagePopover } from "./client/popover";
import { TurnUsageRow } from "./client/turn-usage-row";
import { ThemeBridge } from "./client/theme-bridge";
import { getTheme, resetTheme, subscribeTheme } from "./client/theme-state";
import { bindActiveCache, StatsCache } from "./client/cache";
import { statIcon } from "./client/native-icon";
import { HarnessSettings } from "./client/settings";
import {
  getPreferences,
  resetPreferences,
  subscribePreferences,
} from "./client/preferences";
import { buildMobilePillLabels } from "./client/view-models";
import type { HarnessPreferences } from "./shared/preferences";

const INITIAL_PREFETCH_LIMIT = 24;

interface AgentListSnapshotLike {
  entries: ReadonlyArray<{
    agent: {
      id: string;
      workspaceId?: string | null;
      archivedAt?: string | null;
    };
  }>;
  pageInfo?: {
    hasMore?: boolean;
    nextCursor?: string | null;
  };
  hasMore?: boolean;
  nextCursor?: string | null;
}

function snapshotHasMore(snapshot: AgentListSnapshotLike): boolean {
  return Boolean(
    snapshot.pageInfo?.hasMore ||
      snapshot.pageInfo?.nextCursor ||
      snapshot.hasMore ||
      snapshot.nextCursor,
  );
}

export default function contribute(client: PluginClientContext) {
  const lifetime = new AbortController();
  const agents = new Map<string, string>();
  const agentListeners = new Set<() => void>();
  const cache = new StatsCache((agentId) => client.rpc(readStats, { agentId }));
  const unbindCache = bindActiveCache(cache);
  const pills = new Map<string, PluginButtonRegistration>();
  const pillLabels = new Map<string, { activity?: string; usage?: string }>();
  let currentPreferences = getPreferences();

  const notifyAgentsChanged = () => {
    for (const listener of agentListeners) listener();
  };
  const subscribeAgents = (listener: () => void) => {
    agentListeners.add(listener);
    return () => {
      agentListeners.delete(listener);
    };
  };

  const removeSettings = client.addSettingsScreen({
    id: "settings",
    title: messages.message("title"),
    icon: "Gauge",
    Component: HarnessSettings,
  });
  const removeThemeBridge = client.addSidebarFooterItem({
    id: "theme",
    title: messages.message("title"),
    Component: ThemeBridge,
  });
  const removePanel = client.addAgentPanel({
    id: "stats",
    title: messages.message("title"),
    icon: "Gauge",
    Component: StatsPanel,
  });
  const removeCommand = client.addCommandCenterItem({
    id: "stats",
    title: messages.message("title"),
    icon: "Gauge",
    context: "agent",
    onSelect: ({ openPanel }) => openPanel("stats"),
  });
  const removeTurnUsageRenderer = client.addTimelineRenderer({
    kind: TURN_USAGE_ROW_KIND,
    version: TURN_USAGE_ROW_VERSION,
    schema: turnUsageRowSchema,
    Component: TurnUsageRow,
  });
  const createFooter = () =>
    installFooter({
      isWeb: Platform.OS === "web",
      showFooter: currentPreferences.enabled,
      showTurnUsage: currentPreferences.turnUsageEnabled,
      hasAgent: (id) => agents.has(id),
      subscribeAgents,
      read: (agentId) => cache.read(agentId),
      peek: (agentId) => cache.peek(agentId),
      theme: getTheme,
      subscribeTheme,
      copy: () => ({
        counts: (turns, steps) => client.i18n.t(messages, "counts", { turns, steps }),
        cache: (percent) => client.i18n.t(messages, "cache", { percent }),
        loading: client.i18n.t(messages, "loading"),
        unavailable: client.i18n.t(messages, "unavailable"),
        unsupported: client.i18n.t(messages, "unsupported"),
        error: client.i18n.t(messages, "error"),
        details: client.i18n.t(messages, "details"),
        tokenTitle: client.i18n.t(messages, "tokenTitle"),
        uncached: client.i18n.t(messages, "uncached"),
        cacheRead: client.i18n.t(messages, "cacheRead"),
        cacheWrite: client.i18n.t(messages, "cacheWrite"),
        output: client.i18n.t(messages, "output"),
        modelTime: client.i18n.t(messages, "modelTime"),
        toolTime: client.i18n.t(messages, "toolTime"),
        ttft: client.i18n.t(messages, "ttft"),
        speed: client.i18n.t(messages, "speed"),
        cacheLabel: client.i18n.t(messages, "cacheLabel"),
        duration: (ms) => formatDuration(ms, client.i18n.locale),
        turnTitle: client.i18n.t(messages, "turnUsageTitle"),
        turnConsumed: (total) => client.i18n.t(messages, "turnUsageConsumed", { total }),
        turnModel: client.i18n.t(messages, "turnUsageModel"),
        turnCacheHit: client.i18n.t(messages, "turnUsageCacheHit"),
        turnInput: client.i18n.t(messages, "turnUsageInput"),
        turnCacheRead: client.i18n.t(messages, "turnUsageCacheRead"),
        turnCacheWrite: client.i18n.t(messages, "turnUsageCacheWrite"),
        turnOutput: client.i18n.t(messages, "turnUsageOutput"),
        turnReasoning: (tokens) => client.i18n.t(messages, "turnUsageReasoning", { tokens }),
        costOfficialHint: client.i18n.t(messages, "costOfficialHint"),
        costPartialHint: client.i18n.t(messages, "costPartialHint"),
      }),
    });
  let removeFooter = createFooter();

  const removePreferences = subscribePreferences((value) => {
    const changedPlacement = currentPreferences.mobilePlacement !== value.mobilePlacement;
    const changedFooter =
      currentPreferences.enabled !== value.enabled ||
      currentPreferences.turnUsageEnabled !== value.turnUsageEnabled;
    currentPreferences = value;
    if (changedFooter) {
      removeFooter();
      removeFooter = createFooter();
    }
    if (!value.enabled || changedPlacement) {
      for (const pill of pills.values()) pill.remove();
      pills.clear();
      pillLabels.clear();
    }
    if (value.enabled || value.turnUsageEnabled) {
      let prefetched = 0;
      for (const [id, workspaceId] of agents) {
        const shouldPrefetch = prefetched < INITIAL_PREFETCH_LIMIT;
        if (shouldPrefetch) prefetched++;
        register({ id, workspaceId }, shouldPrefetch);
      }
    }
  });

  function removePills(id: string) {
    for (const kind of ["activity", "usage"]) {
      pills.get(`${id}:${kind}`)?.remove();
      pills.delete(`${id}:${kind}`);
    }
    pillLabels.delete(id);
  }

  function removeAgent(id: string) {
    const existed = agents.delete(id);
    cache.invalidate(id);
    removePills(id);
    return existed;
  }

  function register(
    agent: {
      id: string;
      workspaceId?: string | null;
      archivedAt?: string | null;
    },
    allowPrefetch = true,
  ): boolean {
    if (!agent.workspaceId || agent.archivedAt) {
      return removeAgent(agent.id);
    }
    const previousWorkspace = agents.get(agent.id);
    const newlySeen = previousWorkspace === undefined;
    if (previousWorkspace !== agent.workspaceId) removePills(agent.id);
    agents.set(agent.id, agent.workspaceId);
    if (!currentPreferences.enabled && !currentPreferences.turnUsageEnabled) {
      removePills(agent.id);
      return newlySeen || previousWorkspace !== agent.workspaceId;
    }
    if (allowPrefetch && (newlySeen || !cache.peek(agent.id))) cache.prefetch(agent.id);
    if (!currentPreferences.enabled) {
      removePills(agent.id);
      return newlySeen || previousWorkspace !== agent.workspaceId;
    }
    if (Platform.OS !== "web" && !pills.has(`${agent.id}:activity`)) {
      const updateLabels = (stats: Stats) => {
        if (lifetime.signal.aborted || stats.source !== "session") return;
        const next = buildMobilePillLabels(stats, {
          counts: (turns, steps) => client.i18n.t(messages, "counts", { turns, steps }),
        });
        const prev = pillLabels.get(agent.id);
        if (prev?.activity !== next.activity) {
          pills.get(`${agent.id}:activity`)?.update({ label: next.activity });
        }
        if (prev?.usage !== next.usage) {
          pills.get(`${agent.id}:usage`)?.update({ label: next.usage });
        }
        if (prev?.activity !== next.activity || prev?.usage !== next.usage) {
          pillLabels.set(agent.id, next);
        }
      };
      // The source patch adds this optional field. Older clients keep their track placement.
      const addPill = (
        input: PluginComposerPillContribution<PluginText> & {
          placement: HarnessPreferences["mobilePlacement"];
        },
      ) => client.addComposerPill(input);
      pills.set(
        `${agent.id}:activity`,
        addPill({
          id: "activity",
          workspaceId: agent.workspaceId,
          agentId: agent.id,
          placement: currentPreferences.mobilePlacement,
          button: {
            title: messages.message("details"),
            label: messages.message("title"),
            icon: statIcon("activity", updateLabels, () => cache.peek(agent.id)),
            behavior: { kind: "popover", Content: ActivityPopover },
          },
        }),
      );
      pills.set(
        `${agent.id}:usage`,
        addPill({
          id: "usage",
          workspaceId: agent.workspaceId,
          agentId: agent.id,
          placement: currentPreferences.mobilePlacement,
          button: {
            title: messages.message("tokenTitle"),
            label: messages.message("tokenTitle"),
            icon: statIcon("usage"),
            behavior: { kind: "popover", Content: UsagePopover },
          },
        }),
      );
      const cached = cache.peek(agent.id);
      if (cached) updateLabels(cached);
    }
    return newlySeen || previousWorkspace !== agent.workspaceId;
  }

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      if (lifetime.signal.aborted) return;
      subscription.subscribe({
        snapshot: (snapshot) => {
          if (lifetime.signal.aborted) return;
          const entries = snapshot.entries;
          if (!snapshotHasMore(snapshot as AgentListSnapshotLike)) {
            const present = new Set(entries.map(({ agent }) => agent.id));
            for (const id of agents.keys()) {
              if (!present.has(id)) removeAgent(id);
            }
          }
          let prefetched = 0;
          for (const { agent } of entries) {
            const eligible = Boolean(agent.workspaceId && !agent.archivedAt);
            const allowPrefetch = eligible && prefetched < INITIAL_PREFETCH_LIMIT;
            if (allowPrefetch) prefetched++;
            register(agent, allowPrefetch);
          }
          notifyAgentsChanged();
        },
        update: (message) => {
          if (lifetime.signal.aborted || message.type !== "agent_update") return;
          const change = message.payload;
          if (change.kind === "upsert") {
            const changed = register(change.agent, true);
            if (changed) notifyAgentsChanged();
          } else {
            const removed = removeAgent(change.agentId);
            if (removed) notifyAgentsChanged();
          }
        },
      });
    })
    .catch((error) => {
      if (!lifetime.signal.aborted)
        console.error("[harness-stats] Agent observation failed", error);
    });

  return () => {
    lifetime.abort();
    unbindCache();
    cache.clear();
    removeFooter();
    removeThemeBridge();
    removePreferences();
    removeSettings();
    removeTurnUsageRenderer();
    removeCommand();
    removePanel();
    for (const pill of pills.values()) pill.remove();
    pills.clear();
    pillLabels.clear();
    agents.clear();
    agentListeners.clear();
    resetPreferences();
    resetTheme();
  };
}
