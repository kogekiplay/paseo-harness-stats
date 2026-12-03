import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import type {
  PluginButtonRegistration,
  PluginClientContext,
  PluginComposerPillContribution,
  PluginText,
} from "@getpaseo/plugin/client";
import { emptyStats, type Stats } from "../shared/stats";
import { getPreferences, resetPreferences, setPreferences } from "../client/preferences";
import { getTheme, publishTheme, resetTheme } from "../client/theme-state";

const reactNativeStub = `
export const Platform = { OS: "web" };
export const View = () => null;
export const Text = () => null;
export const Pressable = () => null;
`;

const uiStub = `
export const FlatList = () => null;
export const Icon = () => null;
export const Modal = Object.assign(() => null, { Content: () => null });
export const SettingsCard = () => null;
export const SettingsRow = () => null;
export const SettingsSelect = () => null;
export const SettingsSwitch = () => null;
`;

const pluginClientStub = `
export function defineTranslations(config) {
  return {
    resources: config.resources,
    message(key, values) {
      return { key, values };
    },
  };
}
export function useTranslation() {
  return { t: (key) => String(key), locale: "en" };
}
export function useRpc() {
  return async () => {
    throw new Error("rpc stub not configured");
  };
}
export function useSettings() {
  return {
    status: "loading",
    saving: false,
    saveError: null,
    save: async () => true,
    reset: async () => true,
    reload: async () => {},
  };
}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-native") {
      return {
        shortCircuit: true,
        url: `data:text/javascript;base64,${Buffer.from(reactNativeStub).toString("base64")}`,
      };
    }
    if (specifier === "@getpaseo/plugin/client/ui") {
      return {
        shortCircuit: true,
        url: `data:text/javascript;base64,${Buffer.from(uiStub).toString("base64")}`,
      };
    }
    if (specifier === "@getpaseo/plugin/client") {
      return {
        shortCircuit: true,
        url: `data:text/javascript;base64,${Buffer.from(pluginClientStub).toString("base64")}`,
      };
    }
    return nextResolve(specifier, context);
  },
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

interface MockPillRecord {
  contribution: PluginComposerPillContribution<PluginText>;
  updates: Array<{ label?: PluginText }>;
  removed: boolean;
}

interface SnapshotPayload {
  entries: Array<{
    agent: {
      id: string;
      workspaceId?: string | null;
      archivedAt?: string | null;
    };
  }>;
  pageInfo?: {
    hasMore: boolean;
    nextCursor: string | null;
    prevCursor: string | null;
  };
}

function createMockClient(options?: {
  readStats?: (agentId: string) => Promise<Stats>;
}) {
  const calls = {
    addAgentPanel: [] as unknown[],
    addWorkspacePanel: [] as unknown[],
    addSettingsScreen: [] as unknown[],
    addSidebarFooterItem: [] as unknown[],
    addCommandCenterItem: [] as unknown[],
    addTimelineRenderer: [] as unknown[],
    rpcAgentIds: [] as string[],
    removed: [] as string[],
  };
  const pills: MockPillRecord[] = [];
  let subscriber:
    | {
        snapshot: (payload: SnapshotPayload) => void;
        update: (message: {
          type: string;
          payload:
            | {
                kind: "upsert";
                agent: {
                  id: string;
                  workspaceId?: string | null;
                  archivedAt?: string | null;
                };
              }
            | { kind: "remove"; agentId: string };
        }) => void;
      }
    | null = null;

  let resolveList!: (value: {
    subscription: {
      subscribe: (handlers: NonNullable<typeof subscriber>) => void;
    };
  }) => void;
  const listPromise = new Promise<{
    subscription: {
      subscribe: (handlers: NonNullable<typeof subscriber>) => void;
    };
  }>((resolve) => {
    resolveList = resolve;
  });

  const client = {
    i18n: {
      locale: "en",
      t: (_messages: unknown, key: string, vars?: Record<string, unknown>) => {
        if (key === "counts" && vars) return `${vars.turns} turns ${vars.steps} steps`;
        if (key === "cache" && vars) return `Cache hit ${vars.percent}%`;
        if (key === "turnUsageConsumed" && vars) return `Usage ${vars.total}`;
        return key;
      },
    },
    rpc: async (_contract: unknown, input: { agentId: string }) => {
      calls.rpcAgentIds.push(input.agentId);
      if (options?.readStats) return options.readStats(input.agentId);
      return {
        ...emptyStats("codex"),
        turns: 2,
        steps: 5,
        inputTokens: 2000,
        cachedTokens: 1000,
        outputTokens: 500,
      };
    },
    addSettingsScreen(contrib: unknown) {
      calls.addSettingsScreen.push(contrib);
      return () => {
        calls.removed.push("settings");
      };
    },
    addSidebarFooterItem(contrib: unknown) {
      calls.addSidebarFooterItem.push(contrib);
      return () => {
        calls.removed.push("sidebar");
      };
    },
    addAgentPanel(contrib: unknown) {
      calls.addAgentPanel.push(contrib);
      return () => {
        calls.removed.push("agentPanel");
      };
    },
    addWorkspacePanel(contrib: unknown) {
      calls.addWorkspacePanel.push(contrib);
      return () => {
        calls.removed.push("workspacePanel");
      };
    },
    addCommandCenterItem(contrib: unknown) {
      calls.addCommandCenterItem.push(contrib);
      return () => {
        calls.removed.push("command");
      };
    },
    addTimelineRenderer(contrib: unknown) {
      calls.addTimelineRenderer.push(contrib);
      return () => {
        calls.removed.push("timeline");
      };
    },
    addComposerPill(contribution: PluginComposerPillContribution<PluginText>) {
      const record: MockPillRecord = {
        contribution,
        updates: [],
        removed: false,
      };
      pills.push(record);
      const reg: PluginButtonRegistration<PluginText> = {
        update(patch) {
          record.updates.push({ label: patch.label });
        },
        remove() {
          record.removed = true;
        },
      };
      return reg;
    },
    paseo: {
      agents: {
        list() {
          return listPromise;
        },
      },
    },
  } as unknown as PluginClientContext;

  const readySubscription = () => {
    resolveList({
      subscription: {
        subscribe(handlers) {
          subscriber = handlers;
        },
      },
    });
  };

  return {
    client,
    calls,
    pills,
    readySubscription,
    emitSnapshot(payload: SnapshotPayload) {
      assert.ok(subscriber, "agent subscription should be registered");
      subscriber.snapshot(payload);
    },
    emitUpdate(message: Parameters<NonNullable<typeof subscriber>["update"]>[0]) {
      assert.ok(subscriber, "agent subscription should be registered");
      subscriber.update(message);
    },
  };
}

function setupDom() {
  const dom = new JSDOM(
    `<body>
      <div data-testid="workspace-pane-main">
        <button data-testid="workspace-tab-agent_agent-cold" aria-selected="true">Agent Cold</button>
        <button data-testid="workspace-tab-agent_agent-page2" aria-selected="false">Agent Page 2</button>
        <div><div data-testid="message-input-root"><textarea></textarea></div></div>
      </div>
    </body>`,
    { pretendToBeVisual: true },
  );
  const win = dom.window;
  const doc = win.document;
  const original = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: win,
    document: doc,
    MutationObserver: win.MutationObserver,
    getComputedStyle: win.getComputedStyle.bind(win),
  })) {
    original.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  Object.defineProperty(doc.documentElement, "clientWidth", { value: 1200 });
  Object.defineProperty(doc.documentElement, "clientHeight", { value: 800 });
  Object.defineProperty(win.HTMLElement.prototype, "getClientRects", {
    value() {
      return [this.getBoundingClientRect()];
    },
  });
  Object.defineProperty(win.HTMLElement.prototype, "getBoundingClientRect", {
    value() {
      return { left: 200, right: 400, top: 700, bottom: 724, width: 200, height: 24 };
    },
  });
  return {
    doc,
    win,
    cleanup() {
      win.close();
      for (const [key, descriptor] of original) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

test("contribute registers addAgentPanel, wakes desktop footer on cold start snapshot, handles paginated snapshots, and resets state on cleanup", async () => {
  const rn = (await import("react-native")) as unknown as { Platform: { OS: string } };
  rn.Platform.OS = "web";
  const { default: contribute } = await import("../index.client");

  resetPreferences();
  resetTheme();
  const dom = setupDom();
  const mock = createMockClient();

  const cleanup = contribute(mock.client);
  try {
    // Registered via addAgentPanel (not deprecated addWorkspacePanel)
    assert.equal(mock.calls.addAgentPanel.length, 1);
    assert.equal(mock.calls.addWorkspacePanel.length, 0);
    assert.equal(mock.calls.addSettingsScreen.length, 1);
    assert.equal(mock.calls.addSidebarFooterItem.length, 1);
    assert.equal(mock.calls.addCommandCenterItem.length, 1);
    assert.equal(mock.calls.addTimelineRenderer.length, 1);

    // Before agents.list() resolves, desktop footer is not yet mounted
    assert.equal(dom.doc.querySelector("[data-harness-stats]"), null);

    // Cold-start snapshot arrives with >24 agents and hasMore: true
    mock.readySubscription();
    await flush();

    // First upsert an agent from page 2, then deliver page 1 snapshot with hasMore: true
    mock.emitUpdate({
      type: "agent_update",
      payload: {
        kind: "upsert",
        agent: { id: "agent-page2", workspaceId: "ws-2" },
      },
    });
    const entries = [
      { agent: { id: "agent-cold", workspaceId: "ws-1" } },
      ...Array.from({ length: 29 }, (_, idx) => ({
        agent: { id: `agent-extra-${idx}`, workspaceId: "ws-1" },
      })),
    ];
    mock.emitSnapshot({
      entries,
      pageInfo: { hasMore: true, nextCursor: "cursor-2", prevCursor: null },
    });

    // Wait for rAF-batched wake-up (much shorter than 2000ms poll interval)
    await new Promise((resolve) => setTimeout(resolve, 40));
    await flush();

    const footer = dom.doc.querySelector("[data-harness-stats]");
    assert.ok(footer, "cold-start snapshot should wake desktop footer immediately");
    assert.equal(footer.getAttribute("data-harness-stats"), "agent-cold");

    // Eager prefetch on initial snapshot is bounded (1 upsert + 24 from snapshot = 25 max, not all 30)
    await new Promise((resolve) => setTimeout(resolve, 40));
    const uniquePrefetched = new Set(mock.calls.rpcAgentIds);
    assert.ok(
      uniquePrefetched.size <= 25,
      `expected bounded initial prefetch <= 25, got ${uniquePrefetched.size}`,
    );

    // Switch tab to agent-page2 via aria-selected: it was NOT pruned despite not appearing in page-1 snapshot because hasMore: true
    dom
      .doc.querySelector('[data-testid="workspace-tab-agent_agent-cold"]')!
      .setAttribute("aria-selected", "false");
    dom
      .doc.querySelector('[data-testid="workspace-tab-agent_agent-page2"]')!
      .setAttribute("aria-selected", "true");
    await new Promise((resolve) => setTimeout(resolve, 40));
    await flush();
    assert.equal(
      dom.doc.querySelector("[data-harness-stats]")?.getAttribute("data-harness-stats"),
      "agent-page2",
    );

    // Deliver a complete (non-paginated) snapshot without agent-page2 -> prunes agent-page2
    mock.emitSnapshot({
      entries: [{ agent: { id: "agent-cold", workspaceId: "ws-1" } }],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    await flush();
    assert.equal(
      dom.doc.querySelector("[data-harness-stats]"),
      null,
      "non-paginated snapshot without agent-page2 should prune it",
    );

    // Publish theme & toggle preferences, then verify cleanup resets both
    setPreferences({ enabled: false, turnUsageEnabled: false, mobilePlacement: "track" });
    publishTheme({
      colors: {
        surface0: "#000",
        surface1: "#111",
        surface2: "#222",
        foreground: "#fff",
        foregroundMuted: "#aaa",
        border: "#333",
        accent: "#0f0",
        accentForeground: "#000",
        statusSuccess: "#0f0",
        statusWarning: "#ff0",
        statusDanger: "#f00",
      },
    });
    assert.equal(getPreferences().enabled, false);
    assert.notEqual(getTheme(), null);
  } finally {
    cleanup();
    dom.cleanup();
  }

  assert.equal(getPreferences().enabled, true);
  assert.equal(getPreferences().turnUsageEnabled, true);
  assert.equal(getPreferences().mobilePlacement, "footer");
  assert.equal(getTheme(), null);
  assert.ok(mock.calls.removed.includes("agentPanel"));
  assert.ok(mock.calls.removed.includes("settings"));
});

test("Native mode avoids polling on usage icon, deduplicates pill.update calls, and responds to preference toggles", async () => {
  const rn = (await import("react-native")) as unknown as { Platform: { OS: string } };
  rn.Platform.OS = "ios";
  const { default: contribute } = await import("../index.client");

  resetPreferences();
  resetTheme();
  const stats1: Stats = {
    ...emptyStats("codex"),
    turns: 3,
    steps: 10,
    inputTokens: 4_000,
    cachedTokens: 2_000,
    outputTokens: 1_000,
  };
  const mock = createMockClient({ readStats: async () => stats1 });
  const cleanup = contribute(mock.client);
  try {
    mock.readySubscription();
    await flush();

    // First register agent -> prefetches stats1 and registers activity + usage pills
    mock.emitSnapshot({
      entries: [{ agent: { id: "agent-ios", workspaceId: "ws-ios" } }],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    await flush();

    assert.equal(mock.pills.length, 2);
    const activityPill = mock.pills.find((p) => p.contribution.id === "activity")!;
    const usagePill = mock.pills.find((p) => p.contribution.id === "usage")!;
    assert.ok(activityPill);
    assert.ok(usagePill);

    // Usage pill uses StaticStatIcon (no polling/useQuery), whereas activity pill uses NativeStatIcon
    assert.equal((usagePill.contribution.button.icon as { name?: string }).name, "StaticStatIcon");
    assert.equal(
      (activityPill.contribution.button.icon as { name?: string }).name,
      "NativeStatIcon",
    );

    // Re-registering with cached stats immediately sets both pill labels once;
    // toggling mobilePlacement clears and recreates pills, then duplicate updates do not spam pill.update
    setPreferences({ enabled: true, turnUsageEnabled: true, mobilePlacement: "track" });
    assert.equal(activityPill.removed, true);
    assert.equal(usagePill.removed, true);
    assert.equal(mock.pills.length, 4);

    const newActivity = mock.pills[2];
    const newUsage = mock.pills[3];
    // Cached stats populated both labels once on creation
    assert.equal(newActivity.updates.length, 1);
    assert.equal(newActivity.updates[0].label, "3 turns 10 steps");
    assert.equal(newUsage.updates.length, 1);
    assert.equal(newUsage.updates[0].label, "5K tok · 50%");

    // Re-emitting same agent snapshot does NOT recreate pills or re-send identical labels
    mock.emitSnapshot({
      entries: [{ agent: { id: "agent-ios", workspaceId: "ws-ios" } }],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    });
    assert.equal(mock.pills.length, 4);
    assert.equal(newActivity.updates.length, 1);
    assert.equal(newUsage.updates.length, 1);

    // Disabling enabled removes pills
    setPreferences({ enabled: false, turnUsageEnabled: true, mobilePlacement: "track" });
    assert.equal(newActivity.removed, true);
    assert.equal(newUsage.removed, true);
  } finally {
    cleanup();
  }
});
