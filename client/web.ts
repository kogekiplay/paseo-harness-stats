import { speed, type Stats, type TurnUsage } from "../shared/stats";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  matchTurns,
  type CandidateRowSnapshot,
  type RowRef,
} from "./turn-matcher";
import {
  buildSessionActivityRows,
  buildSessionUsageModel,
  buildTurnBreakdownModel,
  type CostSummaryModel,
} from "./view-models";

// Desktop-only adapter. Keep browser globals here so the native entry stays portable.
interface Rect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}
interface DomNode {
  nodeType?: number;
}
interface Element extends DomNode {
  parentElement: Element | null;
  firstElementChild: Element | null;
  nextElementSibling: Element | null;
  isConnected: boolean;
  clientWidth?: number;
  textContent: string | null;
  style: Record<string, string>;
  title: string;
  type: string;
  id: string;
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  matches?(selector: string): boolean;
  querySelector(selector: string): Element | null;
  querySelectorAll(selector: string): ArrayLike<Element>;
  closest(selector: string): Element | null;
  contains(value: unknown): boolean;
  getClientRects(): ArrayLike<unknown>;
  getBoundingClientRect(): Rect;
  append(...elements: Element[]): void;
  insertBefore(node: Element, child: Element | null): Element;
  replaceChildren(...elements: Element[]): void;
  remove(): void;
  focus(options?: { preventScroll: boolean }): void;
  addEventListener(name: string, listener: (event: DocEvent) => void): void;
}
interface MutationRecord {
  type?: string;
  attributeName?: string | null;
  target: DomNode | null;
  addedNodes: ArrayLike<DomNode>;
  removedNodes: ArrayLike<DomNode>;
}
interface DocEvent {
  target: unknown;
  key?: string;
  preventDefault(): void;
}
declare const document: {
  body: Element;
  hidden: boolean;
  documentElement: { clientWidth: number; clientHeight: number };
  querySelectorAll(selector: string): ArrayLike<Element>;
  createElement(tag: string): Element;
  createElementNS(namespace: string, tag: string): Element;
  addEventListener(name: string, fn: (event: DocEvent) => void, capture?: boolean): void;
  removeEventListener(name: string, fn: (event: DocEvent) => void, capture?: boolean): void;
};
declare const window: {
  addEventListener(name: string, fn: () => void): void;
  removeEventListener(name: string, fn: () => void): void;
  requestAnimationFrame?(callback: () => void): number;
  cancelAnimationFrame?(id: number): void;
};
declare function getComputedStyle(element: Element): {
  color: string;
  backgroundColor: string;
  fontFamily: string;
  display?: string;
};
declare function setInterval(callback: () => void, ms: number): number;
declare function clearInterval(id: number): void;
declare function setTimeout(callback: () => void, ms: number): number;
declare function clearTimeout(id: number): void;
declare class MutationObserver {
  constructor(callback: (records: MutationRecord[]) => void);
  observe(
    target: Element,
    options: {
      childList: boolean;
      subtree: boolean;
      attributes?: boolean;
      attributeFilter?: string[];
    },
  ): void;
  disconnect(): void;
  takeRecords?(): MutationRecord[];
}

export interface FooterCopy {
  counts(turns: number | string, steps: number | string): string;
  cache(percent: string): string;
  loading: string;
  unavailable: string;
  unsupported: string;
  error: string;
  details: string;
  tokenTitle: string;
  uncached: string;
  cacheRead: string;
  cacheWrite: string;
  output: string;
  modelTime: string;
  toolTime: string;
  ttft: string;
  speed: string;
  cacheLabel: string;
  duration?(ms: number | null): string;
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
}
interface Options {
  isWeb: boolean;
  showFooter?: boolean;
  showTurnUsage?: boolean;
  hasAgent(id: string): boolean;
  subscribeAgents?(listener: () => void): () => void;
  read(id: string): Promise<Stats>;
  copy(): FooterCopy;
  peek?(id: string): Stats | undefined;
  theme?(): PluginTheme | null;
  subscribeTheme?(listener: () => void): () => void;
}
type Kind = "activity" | "usage";
interface Reading {
  button: Element;
  label: Element;
  hovered: boolean;
}
interface Palette {
  foreground: string;
  background: string;
  muted: string;
  border: string;
  selected: string;
}
interface TurnButtonEntry {
  footerEl: Element;
  button: Element;
  label: Element;
  turn: TurnUsage;
  hovered: boolean;
  lastBg: string;
  lastColor: string;
  lastState: string;
  lastCompact: boolean;
}
interface Footer {
  row: Element | null;
  activity: Reading | null;
  usage: Reading | null;
  root: Element;
  pane: Element | null;
  agentId: string;
  turnButtons: Map<Element, TurnButtonEntry>;
  busy: boolean;
  stale: boolean;
  stats: Stats | null;
  error: string | null;
}
type Popup =
  | {
      panel: Element;
      footer: Footer;
      anchor: Element;
      kind: Kind;
    }
  | {
      panel: Element;
      footer: Footer;
      anchor: Element;
      kind: "turn-usage";
      entry: TurnButtonEntry;
    };

const RELEVANT_MUTATION_SELECTOR =
  '[data-testid="message-input-root"], [data-testid="turn-footer"], [data-testid^="workspace-pane-"], [data-testid^="workspace-tab-agent_"]';
const ATTRIBUTE_TARGET_SELECTOR =
  '[data-testid^="workspace-tab-agent_"], [data-testid="message-input-root"], [data-testid="turn-footer"]';
const VISIBILITY_CONTAINER_DESCENDANT_SELECTOR =
  '[data-testid="message-input-root"], [data-testid="turn-footer"]';
const PLUGIN_ELEMENT_SELECTOR =
  "[data-harness-turn-usage-button], [data-harness-stats], [data-harness-stats-button], [data-harness-stats-popup]";
const SCROLL_SETTLE_MS = 120;

function isElementNode(node: DomNode | null | undefined): node is Element {
  return Boolean(node && node.nodeType === 1);
}

function matchesSelector(el: Element, selector: string): boolean {
  return typeof el.matches === "function" && el.matches(selector);
}

function isRelevantMutationNode(node: DomNode): boolean {
  if (!isElementNode(node)) return false;
  return (
    matchesSelector(node, RELEVANT_MUTATION_SELECTOR) ||
    node.querySelector(RELEVANT_MUTATION_SELECTOR) !== null
  );
}

function hasNonPluginElementMutation(nodes: ArrayLike<DomNode>): boolean {
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (!isElementNode(node)) continue;
    if (!matchesSelector(node, "[data-harness-turn-usage-button]")) return true;
  }
  return false;
}

function isRelevantAttributeMutation(record: MutationRecord): boolean {
  if (!isElementNode(record.target)) return false;
  const target = record.target;
  if (target === document.body) return false;
  if (matchesSelector(target, PLUGIN_ELEMENT_SELECTOR)) return false;
  if (matchesSelector(target, ATTRIBUTE_TARGET_SELECTOR)) return true;
  const attr = record.attributeName;
  if (attr === "hidden" || attr === "aria-hidden" || attr === "style") {
    return target.querySelector(VISIBILITY_CONTAINER_DESCENDANT_SELECTOR) !== null;
  }
  return false;
}

function hasRelevantMutation(records: MutationRecord[]): boolean {
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.type === "attributes") {
      if (isRelevantAttributeMutation(record)) return true;
      continue;
    }
    for (let j = 0; j < record.addedNodes.length; j++) {
      if (isRelevantMutationNode(record.addedNodes[j])) return true;
    }
    for (let j = 0; j < record.removedNodes.length; j++) {
      if (isRelevantMutationNode(record.removedNodes[j])) return true;
    }
    if (
      isElementNode(record.target) &&
      record.target.closest('[data-testid="turn-footer"]') !== null &&
      (hasNonPluginElementMutation(record.addedNodes) ||
        hasNonPluginElementMutation(record.removedNodes))
    ) {
      return true;
    }
  }
  return false;
}

function hasDisplayNone(
  element: Element,
  stopAt?: Element | null,
  cache?: WeakMap<Element, boolean>,
): boolean {
  const hasComputedStyle = typeof getComputedStyle === "function";
  const boundary = cache ? document.body : stopAt;
  const visited: Element[] = [];
  let cur: Element | null = element;
  let result = false;
  while (cur) {
    if (cache) {
      const cached = cache.get(cur);
      if (cached !== undefined) {
        result = cached;
        break;
      }
      visited.push(cur);
    }
    if (
      cur.style?.display === "none" ||
      (hasComputedStyle && getComputedStyle(cur)?.display === "none")
    ) {
      result = true;
      break;
    }
    if (cur === boundary || cur === document.body) break;
    cur = cur.parentElement;
  }
  if (cache && visited.length > 0) {
    for (let i = 0; i < visited.length; i++) {
      cache.set(visited[i], result);
    }
  }
  return result;
}

function isHiddenInContainer(
  element: Element,
  container: Element,
  cache?: WeakMap<Element, boolean>,
): boolean {
  return (
    element.closest('[hidden], [aria-hidden="true"], [inert]') !== null ||
    hasDisplayNone(element, container, cache)
  );
}

function isElementVisible(
  element: Element,
  stopAt?: Element | null,
  cache?: WeakMap<Element, boolean>,
): boolean {
  return (
    element.isConnected &&
    !element.closest('[hidden], [aria-hidden="true"], [inert]') &&
    !hasDisplayNone(element, stopAt, cache) &&
    element.getClientRects().length > 0
  );
}

const visible = (element: Element, cache?: WeakMap<Element, boolean>) =>
  isElementVisible(element, null, cache);

function findChatContainer(
  root: Element,
  pane: Element | null,
  cache?: WeakMap<Element, boolean>,
): Element | null {
  const ancestors: Element[] = [];
  let node: Element | null = root.parentElement;
  while (node) {
    ancestors.push(node);
    if (node === pane || node === document.body) break;
    node = node.parentElement;
  }
  if (pane && !ancestors.includes(pane)) {
    ancestors.push(pane);
  }
  for (const ancestor of ancestors) {
    const scroll = Array.from(
      ancestor.querySelectorAll('[data-testid="agent-chat-scroll"]'),
    ).find((el) => isElementVisible(el, pane, cache));
    if (scroll) return scroll;
  }
  for (const ancestor of ancestors) {
    const turnFooter = Array.from(
      ancestor.querySelectorAll('[data-testid="turn-footer"]'),
    ).find((el) => isElementVisible(el, pane, cache));
    if (turnFooter) return ancestor;
  }
  return pane;
}

function element(tag: string, text?: string, styles?: Record<string, string>) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (styles) Object.assign(node.style, styles);
  return node;
}

function glyph(kind: Kind, size = 16) {
  const ns = "http://www.w3.org/2000/svg",
    svg = document.createElementNS(ns, "svg");
  for (const [key, value] of Object.entries({
    width: String(size),
    height: String(size),
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.6",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  }))
    svg.setAttribute(key, value);
  const paths =
    kind === "activity"
      ? ["M3.3 17a10 10 0 1 1 17.4 0", "m12 13 4-5", "M12 13h.01"]
      : [
          "M20 6c0 2.2-3.6 4-8 4S4 8.2 4 6s3.6-4 8-4 8 1.8 8 4Z",
          "M4 6v12c0 2.2 3.6 4 8 4s8-1.8 8-4V6",
          "M4 12c0 2.2 3.6 4 8 4s8-1.8 8-4",
        ];
  for (const d of paths) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

function colors(root: Element) {
  const input = root.querySelector('textarea, [contenteditable="true"], input');
  const foreground = getComputedStyle(input ?? root).color;
  let parent: Element | null = root;
  while (parent) {
    const background = getComputedStyle(parent).backgroundColor;
    if (background && background !== "transparent" && background !== "rgba(0, 0, 0, 0)")
      return {
        foreground,
        background,
        muted: foreground,
        border: "color-mix(in srgb, currentColor 12%, transparent)",
        selected: "color-mix(in srgb, currentColor 8%, transparent)",
      };
    parent = parent.parentElement;
  }
  return {
    foreground,
    background: "Canvas",
    muted: foreground,
    border: "color-mix(in srgb, currentColor 12%, transparent)",
    selected: "color-mix(in srgb, currentColor 8%, transparent)",
  };
}

function isWorkingFooter(footerEl: Element): boolean {
  return Boolean(
    footerEl.querySelector(
      '[data-testid="turn-working-indicator"], [data-testid="turn-working-elapsed"]',
    ),
  );
}

function isIgnoredHistoryRow(row: Element): boolean {
  if (row.getAttribute("data-plugin-row") === "true") return true;
  const rowId = row.getAttribute("data-history-row-id");
  if (rowId && rowId.startsWith("user_")) return true;
  return (
    row.getAttribute("data-testid") === "user-message" ||
    row.querySelector('[data-testid="user-message"]') !== null
  );
}

function matchTurnsToFooters(
  container: Element,
  turns: TurnUsage[],
  previousMatched?: Map<Element, TurnUsage>,
  displayNoneCache?: WeakMap<Element, boolean>,
): { matched: Map<Element, TurnUsage>; working: Element[] } {
  const matched = new Map<Element, TurnUsage>();
  const working: Element[] = [];
  const candidateElements: Element[] = [];
  const candidateSnapshots: CandidateRowSnapshot[] = [];
  let recentRows: Element[] = [];
  let seenVisibleIndexed = false;
  const nodes = Array.from(
    container.querySelectorAll('[data-history-row-id], [data-testid="turn-footer"]'),
  );
  for (const el of nodes) {
    if (el.getAttribute("data-testid") === "turn-footer") {
      if (isHiddenInContainer(el, container, displayNoneCache)) continue;
      if (isWorkingFooter(el)) {
        working.push(el);
        recentRows = [];
        continue;
      }
      const row = el.closest("[data-history-row-id]");
      const isAuxiliary = !row;
      const isVirtualized = Boolean(row?.hasAttribute("data-index"));
      if (isVirtualized) seenVisibleIndexed = true;
      const fallbackRows: RowRef[] = [];
      if (isAuxiliary) {
        for (let r = recentRows.length - 1; r >= 0; r--) {
          const recent = recentRows[r];
          if (isIgnoredHistoryRow(recent)) continue;
          fallbackRows.push({
            rowId: recent.getAttribute("data-history-row-id"),
            messageId: recent.getAttribute("data-message-id"),
          });
        }
      }
      candidateElements.push(el);
      candidateSnapshots.push({
        rowId: row?.getAttribute("data-history-row-id") ?? null,
        messageId: row?.getAttribute("data-message-id") ?? null,
        fallbackRows,
        isAuxiliary,
        isVirtualized,
        previousTurnNumber: previousMatched?.get(el)?.turnNumber,
      });
      recentRows = [];
    } else if (el.hasAttribute("data-history-row-id")) {
      if (isIgnoredHistoryRow(el)) continue;
      if (isHiddenInContainer(el, container, displayNoneCache)) continue;
      if (!seenVisibleIndexed && el.hasAttribute("data-index")) {
        seenVisibleIndexed = true;
      }
      recentRows.push(el);
    }
  }
  if (candidateSnapshots.length === 0 || turns.length === 0) return { matched, working };

  const hasVirtualization =
    seenVisibleIndexed ||
    Array.from(container.querySelectorAll("[data-index]")).some(
      (el) => !isHiddenInContainer(el, container, displayNoneCache),
    );

  const assigned = matchTurns(candidateSnapshots, turns, {
    hasWorking: working.length > 0,
    hasVirtualization,
  });

  for (const [candidateIndex, turnIndex] of assigned) {
    matched.set(candidateElements[candidateIndex], turns[turnIndex]);
  }
  return { matched, working };
}

function isPluginTurnButtonOrDescendant(el: Element): boolean {
  return (
    matchesSelector(el, "[data-harness-turn-usage-button]") ||
    el.closest("[data-harness-turn-usage-button]") !== null
  );
}

function findFallbackHost(footerEl: Element): Element {
  let child = footerEl.firstElementChild;
  while (child) {
    if (!isPluginTurnButtonOrDescendant(child)) {
      let nested = child.firstElementChild;
      while (nested) {
        if (!isPluginTurnButtonOrDescendant(nested)) {
          return nested;
        }
        nested = nested.nextElementSibling;
      }
      return child;
    }
    child = child.nextElementSibling;
  }
  return footerEl;
}

function mountTurnButton(footerEl: Element, button: Element) {
  const timingLabel = footerEl.querySelector('[data-testid="turn-footer-timing-label"]');
  const labelButton = timingLabel?.parentElement ?? null;
  const container = labelButton?.parentElement ?? null;
  if (
    labelButton &&
    container &&
    footerEl.contains(container) &&
    !isPluginTurnButtonOrDescendant(container)
  ) {
    if (button.parentElement !== container || button.nextElementSibling !== labelButton) {
      container.insertBefore(button, labelButton);
    }
    return;
  }
  const anchor =
    footerEl.querySelector('[data-testid="assistant-fork-menu"]') ??
    footerEl.querySelector('[data-testid="turn-metrics-trigger"]') ??
    footerEl.querySelector(
      'button:not([data-harness-turn-usage-button]), [role="button"]:not([data-harness-turn-usage-button])',
    );
  const actionHost = anchor?.parentElement ?? null;
  if (actionHost && footerEl.contains(actionHost) && !isPluginTurnButtonOrDescendant(actionHost)) {
    if (button.parentElement !== actionHost) actionHost.append(button);
    return;
  }
  let fallback = findFallbackHost(footerEl);
  if (fallback === button || button.contains(fallback)) {
    fallback = footerEl;
  }
  if (button.parentElement !== fallback) fallback.append(button);
}

export function installFooter(options: Options): () => void {
  const showFooter = options.showFooter ?? true;
  const showTurnUsage = options.showTurnUsage ?? true;
  if (!options.isWeb || typeof document === "undefined") return () => {};
  const pluginRowHideStyle = element(
    "style",
    [
      '[data-history-row-id^="harness-stats/"][data-plugin-row="true"] {',
      "  height: 0 !important;",
      "  min-height: 0 !important;",
      "  max-height: 0 !important;",
      "  margin: 0 !important;",
      "  padding: 0 !important;",
      "  border: 0 !important;",
      "  overflow: hidden !important;",
      "  visibility: hidden !important;",
      "  pointer-events: none !important;",
      "}",
      '[data-history-row-id^="harness-stats/"][data-plugin-row="true"] > * {',
      "  height: 0 !important;",
      "  min-height: 0 !important;",
      "  max-height: 0 !important;",
      "  margin: 0 !important;",
      "  padding: 0 !important;",
      "  border: 0 !important;",
      "  overflow: hidden !important;",
      "}",
    ].join("\n"),
  );
  pluginRowHideStyle.setAttribute("data-harness-turn-usage-row-hide", "");
  document.body.append(pluginRowHideStyle);
  if (!showFooter && !showTurnUsage) {
    return () => {
      pluginRowHideStyle.remove();
    };
  }
  const footers = new Map<Element, Footer>();
  let disposed = false,
    mutating = false,
    popup: Popup | null = null,
    nextId = 0;
  let observer: MutationObserver | null = null;
  let scrollActive = false;
  let pendingMutationTick = false;
  let pendingRefreshTick = false;
  let rafId: number | null = null;
  let fallbackRafTimer: number | null = null;
  let scrollSettleTimer: number | null = null;

  function withMutationGuard<T>(fn: () => T): T {
    const nested = mutating;
    mutating = true;
    try {
      return fn();
    } finally {
      if (!nested) {
        observer?.takeRecords?.();
        mutating = false;
      }
    }
  }

  function isFooterActive(footer: Footer): boolean {
    return (
      !disposed &&
      !footer.stale &&
      footers.get(footer.root) === footer &&
      footer.root.isConnected &&
      (!footer.row || footer.row.isConnected)
    );
  }

  // Reserve the footer in CSS before any session/list/RPC result arrives. The
  // reading is absolutely positioned in that space, so fetching never moves input.
  let reservation: Element | null = null;
  if (showFooter) {
    reservation = element(
      "style",
      '[data-testid="message-input-root"] { margin-bottom: 28px !important; } div:has(> [data-testid="message-input-root"]) { position: relative; }',
    );
    reservation.setAttribute("data-harness-stats-reservation", "");
    document.body.append(reservation);
  }
  let turnUsageStyle: Element | null = null;
  if (showTurnUsage) {
    turnUsageStyle = element(
      "style",
      [
        '[data-harness-turn-usage-button][data-harness-turn-usage-compact="true"] {',
        "  width: 24px !important;",
        "  padding: 0 !important;",
        "  justify-content: center !important;",
        "}",
        '[data-harness-turn-usage-button][data-harness-turn-usage-compact="true"] [data-harness-turn-usage-label] {',
        "  display: none !important;",
        "}",
        "@media (max-width: 480px) {",
        "  [data-harness-turn-usage-button] { width: 24px !important; padding: 0 !important; justify-content: center !important; }",
        "  [data-harness-turn-usage-button] [data-harness-turn-usage-label] { display: none !important; }",
        "}",
        '[data-testid="turn-footer"]:has(> [data-harness-turn-usage-button]),',
        '[data-testid="turn-footer"] :has(> [data-harness-turn-usage-button]) {',
        "  flex-wrap: nowrap !important;",
        "  min-width: 0;",
        "}",
      ].join("\n"),
    );
    turnUsageStyle.setAttribute("data-harness-turn-usage-style", "");
    document.body.append(turnUsageStyle);
  }

  function palette(root: Element): Palette {
    const theme = options.theme?.();
    return theme
      ? {
          foreground: theme.colors.foreground,
          background: theme.colors.surface1,
          muted: theme.colors.foregroundMuted,
          border: theme.colors.border,
          selected: theme.colors.surface2,
        }
      : colors(root);
  }
  function paintButtons(footer: Footer) {
    if (!footer.activity || !footer.usage) return;
    const theme = palette(footer.root);
    for (const reading of [footer.activity, footer.usage]) {
      const open = popup?.anchor === reading.button;
      const highlighted = open || reading.hovered;
      reading.button.style.background = highlighted ? theme.selected : "transparent";
      reading.button.style.color = highlighted ? theme.foreground : "inherit";
      reading.button.setAttribute("data-state", open ? "open" : "closed");
    }
  }
  function paintTurnButton(
    footer: Footer,
    entry: TurnButtonEntry,
    precomputedTheme?: Palette,
    precomputedCopy?: FooterCopy,
    compact?: boolean,
  ) {
    const theme = precomputedTheme ?? palette(footer.root);
    const copy = precomputedCopy ?? options.copy();
    const model = buildTurnBreakdownModel(entry.turn, copy);
    const open = popup?.anchor === entry.button;
    const highlighted = open || entry.hovered;
    const turnAttr = String(entry.turn.turnNumber);
    if (entry.button.getAttribute("data-harness-turn-usage-button") !== turnAttr) {
      entry.button.setAttribute("data-harness-turn-usage-button", turnAttr);
    }
    if (entry.label.textContent !== model.triggerText) entry.label.textContent = model.triggerText;
    if (entry.button.getAttribute("aria-label") !== model.triggerText) {
      entry.button.setAttribute("aria-label", model.triggerText);
    }
    const nextTitle = open ? "" : model.buttonTitle;
    if (entry.button.title !== nextTitle) entry.button.title = nextTitle;
    const nextBg = highlighted ? theme.selected : "transparent";
    if (entry.lastBg !== nextBg) {
      entry.button.style.background = nextBg;
      entry.lastBg = nextBg;
    }
    const nextColor = highlighted ? theme.foreground : theme.muted;
    if (entry.lastColor !== nextColor) {
      entry.button.style.color = nextColor;
      entry.lastColor = nextColor;
    }
    const nextState = open ? "open" : "closed";
    if (entry.lastState !== nextState) {
      entry.button.setAttribute("data-state", nextState);
      entry.lastState = nextState;
    }
    if (compact !== undefined && entry.lastCompact !== compact) {
      if (compact) entry.button.setAttribute("data-harness-turn-usage-compact", "true");
      else entry.button.removeAttribute("data-harness-turn-usage-compact");
      entry.lastCompact = compact;
    }
  }
  function close(restoreFocus = false) {
    if (!popup) return;
    const current = popup;
    popup = null;
    withMutationGuard(() => {
      current.panel.remove();
      current.anchor.setAttribute("aria-expanded", "false");
      current.anchor.removeAttribute("aria-controls");
      if (current.kind === "turn-usage") {
        paintTurnButton(current.footer, current.entry);
      } else {
        paintButtons(current.footer);
        if (current.footer.stats && !current.footer.error) {
          const copy = options.copy();
          const stats = current.footer.stats;
          if (current.kind === "activity" && current.footer.activity) {
            const tps = speed(stats);
            current.footer.activity.button.title =
              copy.counts(stats.turns, stats.steps) +
              (tps === null ? "" : ` · ${Math.round(tps)} tok/s`);
          } else if (current.kind === "usage" && current.footer.usage) {
            current.footer.usage.button.title = buildSessionUsageModel(stats, copy).desktopTitle;
          }
        }
      }
    });
    if (restoreFocus && current.anchor.isConnected) current.anchor.focus({ preventScroll: true });
  }
  function position() {
    if (!popup) return;
    if (!visible(popup.anchor)) {
      close();
      return;
    }
    const { panel, anchor, kind } = popup;
    const rect = anchor.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = document.documentElement.clientHeight;
    if (
      rect.bottom < 0 ||
      rect.top > viewportHeight ||
      rect.right < 0 ||
      rect.left > viewportWidth
    ) {
      close();
      return;
    }
    const scrollContainer = anchor.closest('[data-testid="agent-chat-scroll"]');
    if (scrollContainer && visible(scrollContainer)) {
      const containerRect = scrollContainer.getBoundingClientRect();
      if (
        containerRect.height > 0 &&
        (rect.bottom < containerRect.top ||
          rect.top > containerRect.bottom ||
          rect.right < containerRect.left ||
          rect.left > containerRect.right)
      ) {
        close();
        return;
      }
    }
    const maxWidth = kind === "turn-usage" ? 400 : 380;
    const width = Math.min(maxWidth, Math.max(0, viewportWidth - 24));
    panel.style.width = `${width}px`;
    const bounds = panel.getBoundingClientRect();
    const left = Math.max(12, Math.min(rect.left, viewportWidth - width - 12));
    const preferredTop = rect.top - bounds.height - 8;
    const top =
      preferredTop >= 12
        ? preferredTop
        : Math.max(12, Math.min(rect.bottom + 8, viewportHeight - bounds.height - 12));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
  }
  function renderPopup() {
    if (!popup) return;
    const current = popup;
    withMutationGuard(() => {
      const { panel, footer } = current,
        copy = options.copy();
      const theme = palette(footer.root);
      panel.style.color = theme.foreground;
      panel.style.background = theme.background;
      panel.style.borderColor = theme.border;
      const input = footer.root.querySelector('textarea, [contenteditable="true"], input');
      panel.style.fontFamily = getComputedStyle(input ?? footer.root).fontFamily;

      const buildCostHeading = (
        titleText: string,
        cost: CostSummaryModel,
        exactTotalText: string,
      ) => {
        const heading = element("div", undefined, {
          display: "flex",
          flexDirection: "column",
          gap: "4px",
          paddingBottom: "16px",
          marginBottom: "15px",
          borderBottom: `1px solid ${theme.border}`,
        });
        const topRow = element("div", undefined, {
          display: "flex",
          alignItems: "center",
          gap: "9px",
        });
        const title = element("span", titleText, {
          flex: "1",
          fontWeight: "600",
        });
        title.id = `${panel.id}-title`;
        topRow.append(
          glyph("usage", 16),
          title,
          element("span", cost.detailUsd, {
            fontWeight: "600",
            whiteSpace: "nowrap",
            fontVariantNumeric: "tabular-nums",
            color: theme.foreground,
          }),
        );
        const subRow = element("div", undefined, {
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: "12px",
          fontSize: "12px",
          color: theme.muted,
        });
        subRow.append(
          element("span", cost.hint),
          element("span", exactTotalText, {
            whiteSpace: "nowrap",
            fontVariantNumeric: "tabular-nums",
          }),
        );
        heading.append(topRow, subRow);
        panel.setAttribute("aria-labelledby", title.id);
        return heading;
      };

      const buildCostRow = (
        label: string,
        usdFormatted: string,
        tokensEl: Element,
        rateFormatted?: string,
      ) => {
        const row = element("div", undefined, {
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: "16px",
        });
        const left = element("div", undefined, {
          display: "flex",
          flexDirection: "column",
          gap: "2px",
          flexShrink: "0",
        });
        left.append(element("span", label));
        if (rateFormatted !== undefined) {
          left.append(
            element("span", rateFormatted, {
              fontSize: "11px",
              opacity: "0.78",
              fontVariantNumeric: "tabular-nums",
            }),
          );
        }
        const right = element("div", undefined, {
          display: "flex",
          flexDirection: "column",
          alignItems: "flex-end",
          gap: "2px",
          textAlign: "right",
          fontVariantNumeric: "tabular-nums",
          minWidth: "0",
        });
        right.append(
          element("span", usdFormatted, {
            color: theme.foreground,
            fontWeight: "500",
            whiteSpace: "nowrap",
          }),
          tokensEl,
        );
        row.append(left, right);
        return row;
      };

      if (current.kind === "turn-usage") {
        paintTurnButton(footer, current.entry);
        const model = buildTurnBreakdownModel(current.entry.turn, copy);
        let heading: Element;
        if (model.cost) {
          heading = buildCostHeading(model.title, model.cost, model.exactTotalText);
        } else {
          heading = element("div", undefined, {
            display: "flex",
            alignItems: "center",
            gap: "9px",
            paddingBottom: "16px",
            marginBottom: "15px",
            borderBottom: `1px solid ${theme.border}`,
          });
          const title = element("span", model.title, {
            flex: "1",
            fontWeight: "600",
          });
          title.id = `${panel.id}-title`;
          heading.append(
            glyph("usage", 16),
            title,
            element("span", model.exactTotalText, {
              fontWeight: "600",
              whiteSpace: "nowrap",
              fontVariantNumeric: "tabular-nums",
            }),
          );
          panel.setAttribute("aria-labelledby", title.id);
        }
        const body = element("div", undefined, {
          display: "flex",
          flexDirection: "column",
          gap: "14px",
          color: theme.muted,
          fontSize: "13px",
        });
        const appendRow = (label: string, valueEl: Element) => {
          const row = element("div", undefined, {
            display: "flex",
            justifyContent: "space-between",
            alignItems: "baseline",
            gap: "16px",
          });
          row.append(element("span", label, { flexShrink: "0" }), valueEl);
          body.append(row);
        };
        for (const meta of model.metaRows) {
          const isRoute = meta.label === (copy.turnModel ?? "Provider / model");
          appendRow(
            meta.label,
            element("span", meta.value, {
              textAlign: "right",
              ...(isRoute
                ? { overflowWrap: "anywhere", minWidth: "0" }
                : { whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }),
              color: theme.foreground,
            }),
          );
        }
        for (const row of model.rows) {
          if (model.cost && row.usdFormatted !== undefined) {
            const tokensEl = row.suffix
              ? (() => {
                  const wrap = element("span", undefined, {
                    fontSize: "12px",
                    color: theme.muted,
                    textAlign: "right",
                    fontVariantNumeric: "tabular-nums",
                  });
                  wrap.append(
                    element("span", row.tokens, { whiteSpace: "nowrap" }),
                    element("span", row.suffix, {
                      color: theme.muted,
                      opacity: "0.78",
                      whiteSpace: "nowrap",
                    }),
                  );
                  return wrap;
                })()
              : element("span", row.tokens, {
                  fontSize: "12px",
                  color: theme.muted,
                  whiteSpace: "nowrap",
                });
            body.append(buildCostRow(row.label, row.usdFormatted, tokensEl, row.rateFormatted));
          } else if (row.suffix) {
            const valueEl = element("span", undefined, {
              textAlign: "right",
              fontVariantNumeric: "tabular-nums",
              color: theme.foreground,
            });
            valueEl.append(
              element("span", row.tokens, { whiteSpace: "nowrap" }),
              element("span", row.suffix, { color: theme.muted, whiteSpace: "nowrap" }),
            );
            appendRow(row.label, valueEl);
          } else {
            appendRow(
              row.label,
              element("span", row.tokens, {
                textAlign: "right",
                whiteSpace: "nowrap",
                fontVariantNumeric: "tabular-nums",
                color: theme.foreground,
              }),
            );
          }
        }
        panel.replaceChildren(heading, body);
        position();
        return;
      }

      const { kind } = current,
        stats = footer.stats;
      paintButtons(footer);
      const usageModel =
        kind === "usage" && stats && !footer.error ? buildSessionUsageModel(stats, copy) : null;
      const usageCost = usageModel?.cost;
      let heading: Element;
      if (usageCost && usageModel) {
        heading = buildCostHeading(copy.tokenTitle, usageCost, usageModel.exactTotalText);
      } else {
        heading = element("div", undefined, {
          display: "flex",
          alignItems: "center",
          gap: "9px",
          paddingBottom: "16px",
          marginBottom: "15px",
          borderBottom: `1px solid ${theme.border}`,
        });
        const title = element("span", kind === "activity" ? copy.details : copy.tokenTitle, {
          flex: "1",
          fontWeight: "600",
        });
        title.id = `${panel.id}-title`;
        const value =
          stats && !footer.error
            ? kind === "activity"
              ? copy.counts(stats.turns, stats.steps)
              : (usageModel?.exactTotalText ?? "")
            : "";
        heading.append(
          glyph(kind),
          title,
          element("span", value, { fontWeight: "600", whiteSpace: "nowrap" }),
        );
        panel.setAttribute("aria-labelledby", title.id);
      }
      const body = element("div", undefined, {
        display: "flex",
        flexDirection: "column",
        gap: "14px",
        color: theme.muted,
        fontSize: "13px",
      });
      if (!stats || footer.error) {
        body.append(element("span", footer.error ?? copy.loading));
      } else if (usageCost && usageModel) {
        const cacheRow = element("div", undefined, {
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          gap: "16px",
        });
        cacheRow.append(
          element("span", copy.cacheLabel),
          element("span", usageModel.cacheHitText, {
            textAlign: "right",
            whiteSpace: "nowrap",
            fontVariantNumeric: "tabular-nums",
            color: theme.foreground,
          }),
        );
        body.append(cacheRow);
        for (const row of usageModel.rows) {
          body.append(
            buildCostRow(
              row.label,
              row.usdFormatted ?? "",
              element("span", row.tokens, {
                fontSize: "12px",
                color: theme.muted,
                whiteSpace: "nowrap",
              }),
              row.rateFormatted,
            ),
          );
        }
      } else {
        const rows =
          kind === "activity"
            ? buildSessionActivityRows(stats, copy)
            : usageModel
              ? [
                  { label: copy.cacheLabel, value: usageModel.cacheHitText },
                  ...usageModel.rows.map((r) => ({ label: r.label, value: r.tokens })),
                ]
              : [];
        for (const { label, value: reading } of rows) {
          const row = element("div", undefined, {
            display: "flex",
            justifyContent: "space-between",
            alignItems: "baseline",
            gap: "16px",
          });
          row.append(
            element("span", label),
            element("span", reading, {
              textAlign: "right",
              whiteSpace: "nowrap",
              fontVariantNumeric: "tabular-nums",
            }),
          );
          body.append(row);
        }
      }
      panel.replaceChildren(heading, body);
      position();
    });
  }
  function createPopupPanel(kind: Popup["kind"], anchor: Element) {
    const panel = element("div", undefined, {
      position: "fixed",
      zIndex: "10000",
      boxSizing: "border-box",
      borderRadius: "18px",
      padding: "20px",
      border: "1px solid color-mix(in srgb, currentColor 8%, transparent)",
      boxShadow: "0 6px 30px rgb(0 0 0 / 10%)",
      fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
      fontSize: "14px",
      lineHeight: "20px",
      maxHeight: "calc(100dvh - 24px)",
      overflowY: "auto",
    });
    panel.id = `harness-stats-popup-${++nextId}`;
    panel.setAttribute("data-harness-stats-popup", kind);
    panel.setAttribute("role", "dialog");
    panel.setAttribute("tabindex", "-1");
    anchor.setAttribute("aria-expanded", "true");
    anchor.setAttribute("aria-controls", panel.id);
    anchor.title = "";
    document.body.append(panel);
    return panel;
  }
  function toggle(footer: Footer, kind: Kind) {
    const target = footer[kind];
    if (!target) return;
    const anchor = target.button;
    if (popup?.anchor === anchor) {
      close(true);
      return;
    }
    close();
    const panel = withMutationGuard(() => createPopupPanel(kind, anchor));
    popup = { panel, footer, anchor, kind };
    renderPopup();
    panel.focus({ preventScroll: true });
  }
  function toggleTurnUsage(footer: Footer, entry: TurnButtonEntry) {
    const anchor = entry.button;
    if (popup?.anchor === anchor) {
      close(true);
      return;
    }
    close();
    const panel = withMutationGuard(() => createPopupPanel("turn-usage", anchor));
    popup = { panel, footer, anchor, kind: "turn-usage", entry };
    renderPopup();
    panel.focus({ preventScroll: true });
  }
  function createTurnButton(
    footer: Footer,
    footerEl: Element,
    turn: TurnUsage,
    theme: Palette,
  ): TurnButtonEntry {
    const button = element("button", undefined, {
      display: "inline-flex",
      alignItems: "center",
      alignSelf: "center",
      gap: "5px",
      height: "24px",
      maxHeight: "24px",
      minWidth: "24px",
      maxWidth: "100%",
      boxSizing: "border-box",
      overflow: "hidden",
      padding: "0 6px",
      margin: "0",
      border: "0",
      borderRadius: "6px",
      background: "transparent",
      color: theme.muted,
      fontSize: "12px",
      lineHeight: "18px",
      fontFamily: "inherit",
      fontVariantNumeric: "tabular-nums",
      whiteSpace: "nowrap",
      flexShrink: "1",
      cursor: "pointer",
      userSelect: "none",
    });
    button.type = "button";
    button.setAttribute("data-harness-turn-usage-button", String(turn.turnNumber));
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("data-state", "closed");
    const icon = glyph("usage", 14);
    icon.style.flexShrink = "0";
    const label = element("span", undefined, {
      minWidth: "0",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    });
    label.setAttribute("data-harness-turn-usage-label", "");
    button.append(icon, label);
    const entry: TurnButtonEntry = {
      footerEl,
      button,
      label,
      turn,
      hovered: false,
      lastBg: "transparent",
      lastColor: theme.muted,
      lastState: "closed",
      lastCompact: false,
    };
    button.addEventListener("click", () => toggleTurnUsage(footer, entry));
    button.addEventListener("mouseenter", () => {
      entry.hovered = true;
      withMutationGuard(() => paintTurnButton(footer, entry));
    });
    button.addEventListener("mouseleave", () => {
      entry.hovered = false;
      withMutationGuard(() => paintTurnButton(footer, entry));
    });
    return entry;
  }
  function syncTurnUsage(footer: Footer, displayNoneCache?: WeakMap<Element, boolean>) {
    if (!showTurnUsage) return;
    withMutationGuard(() => {
      const cache = displayNoneCache ?? new WeakMap<Element, boolean>();
      const container = findChatContainer(footer.root, footer.pane, cache);
      const stats = footer.stats;
      const turns =
        stats && stats.source === "session"
          ? stats.turnUsages.filter((turn) => turn.totalTokens > 0)
          : [];
      if (!container || turns.length === 0) {
        for (const entry of footer.turnButtons.values()) {
          if (popup?.kind === "turn-usage" && popup.entry === entry) close();
          entry.button.remove();
        }
        footer.turnButtons.clear();
        return;
      }

      const previousMatched = new Map<Element, TurnUsage>();
      for (const [footerEl, entry] of footer.turnButtons) {
        previousMatched.set(footerEl, entry.turn);
      }
      const { matched, working } = matchTurnsToFooters(container, turns, previousMatched, cache);

      const containerWidth = container.clientWidth ?? 0;
      const compact = containerWidth > 0 && containerWidth <= 480;
      const theme = matched.size > 0 ? palette(footer.root) : null;
      const copy = matched.size > 0 ? options.copy() : null;

      for (const workingEl of working) {
        const stale = footer.turnButtons.get(workingEl);
        if (stale) {
          if (popup?.kind === "turn-usage" && popup.entry === stale) close();
          stale.button.remove();
          footer.turnButtons.delete(workingEl);
        }
        const stray = workingEl.querySelector("[data-harness-turn-usage-button]");
        if (stray) stray.remove();
      }

      for (const [footerEl, entry] of footer.turnButtons) {
        if (!matched.has(footerEl) || !footerEl.isConnected) {
          if (popup?.kind === "turn-usage" && popup.entry === entry) close();
          entry.button.remove();
          footer.turnButtons.delete(footerEl);
        }
      }

      if (theme && copy) {
        for (const [footerEl, turn] of matched) {
          let entry = footer.turnButtons.get(footerEl);
          if (!entry) {
            entry = createTurnButton(footer, footerEl, turn, theme);
            footer.turnButtons.set(footerEl, entry);
          } else {
            entry.turn = turn;
          }
          mountTurnButton(footerEl, entry.button);
          paintTurnButton(footer, entry, theme, copy, compact);
        }
      }
    });
  }
  function create(
    root: Element,
    pane: Element | null,
    agentId: string,
    displayNoneCache?: WeakMap<Element, boolean>,
  ): Footer {
    let row: Element | null = null;
    let activity: Reading | null = null;
    let usage: Reading | null = null;
    const footer: Footer = {
      root,
      pane,
      row: null,
      agentId,
      activity: null,
      usage: null,
      turnButtons: new Map(),
      busy: false,
      stale: false,
      stats: null,
      error: null,
    };
    if (showFooter) {
      withMutationGuard(() => {
        row = element("div", undefined, {
          position: "absolute",
          bottom: "0",
          left: "0",
          display: "flex",
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          flexWrap: "nowrap",
          columnGap: "16px",
          width: "100%",
          height: "24px",
          boxSizing: "border-box",
          padding: "0 8px",
          fontSize: "12px",
          lineHeight: "18px",
          fontFamily: "inherit",
          fontVariantNumeric: "tabular-nums",
          flexShrink: "0",
        });
        row.setAttribute("data-harness-stats", agentId);
        row.setAttribute("role", "group");
        const reading = (kind: Kind): Reading => {
          const button = element("button", undefined, {
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "7px",
            padding: "3px 6px",
            margin: "0",
            color: "inherit",
            background: "transparent",
            border: "0",
            borderRadius: "7px",
            font: "inherit",
            cursor: "pointer",
            whiteSpace: "nowrap",
            minWidth: "0",
            maxWidth: "65%",
            flexShrink: "1",
            userSelect: "none",
          });
          button.type = "button";
          button.setAttribute("aria-haspopup", "dialog");
          button.setAttribute("aria-expanded", "false");
          button.setAttribute("data-harness-stats-button", kind);
          const label = element("span", undefined, {
            overflow: "hidden",
            textOverflow: "ellipsis",
            minWidth: "0",
          });
          const icon = glyph(kind);
          icon.style.flexShrink = "0";
          button.append(icon, label);
          button.addEventListener("click", () => toggle(footer, kind));
          const readingObj: Reading = { button, label, hovered: false };
          button.setAttribute("data-state", "closed");
          button.addEventListener("mouseenter", () => {
            readingObj.hovered = true;
            withMutationGuard(() => paintButtons(footer));
          });
          button.addEventListener("mouseleave", () => {
            readingObj.hovered = false;
            withMutationGuard(() => paintButtons(footer));
          });
          return readingObj;
        };
        activity = reading("activity");
        usage = reading("usage");
        footer.row = row;
        footer.activity = activity;
        footer.usage = usage;
        row.append(activity.button, usage.button);
        root.parentElement?.append(row);
      });
    }
    const cached = options.peek?.(agentId);
    if (cached) paint(footer, cached, displayNoneCache);
    else if (footer.row) {
      withMutationGuard(() => {
        if (footer.row) footer.row.style.visibility = "hidden";
      });
    }
    return footer;
  }
  function paint(
    footer: Footer,
    stats: Stats,
    displayNoneCache?: WeakMap<Element, boolean>,
    deferTurnUsage = false,
  ) {
    const copy = options.copy();
    footer.stats = stats;
    footer.error = stats.source === "session" ? null : copy[stats.source];
    if (footer.row && footer.activity && footer.usage) {
      withMutationGuard(() => {
        if (!footer.row || !footer.activity || !footer.usage) return;
        footer.row.style.visibility = "visible";
        footer.row.style.color = palette(footer.root).muted;
        paintButtons(footer);
        if (footer.error) {
          footer.activity.label.textContent = footer.error;
          footer.usage.button.style.display = "none";
        } else {
          const tps = speed(stats);
          const activity =
            copy.counts(stats.turns, stats.steps) +
            (tps === null ? "" : ` · ${Math.round(tps)} tok/s`);
          const usageModel = buildSessionUsageModel(stats, copy);
          if (footer.activity.label.textContent !== activity)
            footer.activity.label.textContent = activity;
          if (footer.usage.label.textContent !== usageModel.desktopLabel)
            footer.usage.label.textContent = usageModel.desktopLabel;
          if (popup?.anchor !== footer.activity.button) footer.activity.button.title = activity;
          if (popup?.anchor !== footer.usage.button)
            footer.usage.button.title = usageModel.desktopTitle;
          footer.usage.button.style.display = "inline-flex";
        }
      });
    }
    if (deferTurnUsage) {
      if (showTurnUsage) pendingMutationTick = true;
    } else {
      syncTurnUsage(footer, displayNoneCache);
    }
  }
  function removeFooterState(root: Element, footer: Footer) {
    footer.stale = true;
    if (popup?.footer === footer) close();
    withMutationGuard(() => {
      footer.row?.remove();
      for (const entry of footer.turnButtons.values()) entry.button.remove();
      footer.turnButtons.clear();
    });
    footers.delete(root);
  }
  async function update(footer: Footer) {
    if (footer.busy || !isFooterActive(footer)) return;
    footer.busy = true;
    const copy = options.copy();
    if (footer.row) {
      withMutationGuard(() => {
        if (!footer.row) return;
        footer.row.style.color = palette(footer.root).muted;
        footer.row.setAttribute("aria-label", copy.details);
      });
    }
    try {
      const stats = await options.read(footer.agentId);
      if (!isFooterActive(footer)) return;
      paint(footer, stats, undefined, scrollActive);
    } catch {
      if (isFooterActive(footer)) {
        footer.error = copy.error;
        if (footer.row && footer.activity && footer.usage) {
          withMutationGuard(() => {
            if (!footer.row || !footer.activity || !footer.usage) return;
            footer.row.style.visibility = "visible";
            footer.activity.label.textContent = copy.error;
            footer.usage.button.style.display = "none";
          });
        }
      }
    } finally {
      footer.busy = false;
      if (isFooterActive(footer) && popup?.footer === footer) renderPopup();
    }
  }
  function cancelScheduledTick() {
    if (rafId !== null) {
      if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
      }
      rafId = null;
    }
    if (fallbackRafTimer !== null) {
      clearTimeout(fallbackRafTimer);
      fallbackRafTimer = null;
    }
  }
  function flushScheduledTick() {
    cancelScheduledTick();
    const refresh = pendingRefreshTick;
    pendingMutationTick = false;
    pendingRefreshTick = false;
    if (disposed || document.hidden) return;
    tick(refresh);
  }
  function scheduleMutationTick() {
    if (disposed) return;
    pendingMutationTick = true;
    if (scrollActive) return;
    if (rafId !== null || fallbackRafTimer !== null) return;
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      rafId = window.requestAnimationFrame(flushScheduledTick);
    } else {
      fallbackRafTimer = setTimeout(flushScheduledTick, 16);
    }
  }
  function tick(refresh = true) {
    cancelScheduledTick();
    pendingMutationTick = false;
    pendingRefreshTick = false;
    if (disposed || document.hidden) return;
    const displayNoneCache = new WeakMap<Element, boolean>();
    const active = new Set<Element>();
    for (const root of Array.from(
      document.querySelectorAll('[data-testid="message-input-root"]'),
    )) {
      if (!isElementVisible(root, null, displayNoneCache)) continue;
      const pane = root.closest('[data-testid^="workspace-pane-"]');
      const tab = pane?.querySelector(
        '[data-testid^="workspace-tab-agent_"][aria-selected="true"]',
      );
      const agentId = tab?.getAttribute("data-testid")?.slice("workspace-tab-agent_".length);
      if (!agentId || !options.hasAgent(agentId)) continue;
      active.add(root);
      let footer = footers.get(root);
      if (
        footer &&
        (footer.agentId !== agentId ||
          footer.pane !== pane ||
          (showFooter && footer.row && !footer.row.isConnected))
      ) {
        removeFooterState(root, footer);
        footer = undefined;
      }
      const created = !footer;
      if (!footer) {
        footer = create(root, pane, agentId, displayNoneCache);
        footers.set(root, footer);
      }
      if (refresh || created) void update(footer);
      else if (showTurnUsage && footer.stats) syncTurnUsage(footer, displayNoneCache);
    }
    for (const [root, footer] of footers)
      if (!active.has(root)) removeFooterState(root, footer);
  }
  const outside = (event: DocEvent) => {
    if (popup && !popup.panel.contains(event.target) && !popup.anchor.contains(event.target))
      close();
  };
  const keydown = (event: DocEvent) => {
    if (event.key === "Escape" && popup) {
      event.preventDefault();
      close(true);
    }
  };
  const onScroll = (event: DocEvent) => {
    if (disposed) return;
    if (popup && popup.panel.contains(event.target)) return;
    if (popup) position();
    scrollActive = true;
    cancelScheduledTick();
    if (scrollSettleTimer !== null) {
      clearTimeout(scrollSettleTimer);
    }
    scrollSettleTimer = setTimeout(() => {
      scrollSettleTimer = null;
      scrollActive = false;
      if (disposed) return;
      if (pendingMutationTick || pendingRefreshTick) {
        flushScheduledTick();
      }
    }, SCROLL_SETTLE_MS);
  };
  const onResize = () => {
    if (disposed) return;
    if (popup) position();
    if (showTurnUsage && footers.size > 0) scheduleMutationTick();
  };
  const onVisibilityChange = () => {
    if (disposed || document.hidden) return;
    if (scrollActive) {
      pendingRefreshTick = true;
      return;
    }
    tick(true);
  };
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("click", outside, true);
  document.addEventListener("keydown", keydown);
  document.addEventListener("scroll", onScroll, true);
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("resize", onResize);
  observer = new MutationObserver((records) => {
    if (disposed || mutating) return;
    if (pendingMutationTick || pendingRefreshTick) return;
    if (!hasRelevantMutation(records)) return;
    scheduleMutationTick();
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["aria-selected", "hidden", "aria-hidden", "style"],
  });
  const timer = setInterval(() => {
    if (disposed || document.hidden) return;
    if (scrollActive) {
      pendingRefreshTick = true;
      return;
    }
    tick(true);
  }, 2000);
  tick();
  const removeAgents = options.subscribeAgents?.(() => {
    scheduleMutationTick();
  });
  const removeTheme = options.subscribeTheme?.(() => {
    withMutationGuard(() => {
      const copy = options.copy();
      for (const footer of footers.values()) {
        const theme = palette(footer.root);
        if (footer.row) {
          footer.row.style.color = theme.muted;
          paintButtons(footer);
        }
        for (const entry of footer.turnButtons.values()) {
          paintTurnButton(footer, entry, theme, copy);
        }
      }
    });
    renderPopup();
  });
  return () => {
    disposed = true;
    cancelScheduledTick();
    if (scrollSettleTimer !== null) {
      clearTimeout(scrollSettleTimer);
      scrollSettleTimer = null;
    }
    scrollActive = false;
    pendingMutationTick = false;
    pendingRefreshTick = false;
    clearInterval(timer);
    observer?.disconnect();
    removeAgents?.();
    removeTheme?.();
    close();
    pluginRowHideStyle.remove();
    reservation?.remove();
    turnUsageStyle?.remove();
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("click", outside, true);
    document.removeEventListener("keydown", keydown);
    document.removeEventListener("scroll", onScroll, true);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("resize", onResize);
    for (const footer of footers.values()) {
      footer.stale = true;
      footer.row?.remove();
      for (const entry of footer.turnButtons.values()) entry.button.remove();
      footer.turnButtons.clear();
    }
    footers.clear();
  };
}
