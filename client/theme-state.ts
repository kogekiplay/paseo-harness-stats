import type { PluginTheme } from "@getpaseo/plugin";

let current: PluginTheme | null = null;
const listeners = new Set<() => void>();

function sameTheme(a: PluginTheme | null, b: PluginTheme): boolean {
  if (a === b) return true;
  if (!a) return false;
  const keys = Object.keys(b.colors) as Array<keyof PluginTheme["colors"]>;
  if (Object.keys(a.colors).length !== keys.length) return false;
  for (const key of keys) {
    if (a.colors[key] !== b.colors[key]) return false;
  }
  return true;
}

export const getTheme = () => current;

export function publishTheme(theme: PluginTheme) {
  if (sameTheme(current, theme)) return;
  current = theme;
  for (const listener of listeners) listener();
}

export function subscribeTheme(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetTheme() {
  current = null;
  listeners.clear();
}
