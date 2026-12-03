import type { HarnessPreferences } from "../shared/preferences";

const DEFAULT_PREFERENCES: HarnessPreferences = {
  enabled: true,
  turnUsageEnabled: true,
  mobilePlacement: "footer",
};

let current: HarnessPreferences = { ...DEFAULT_PREFERENCES };
const listeners = new Set<(value: HarnessPreferences) => void>();

export function getPreferences(): HarnessPreferences {
  return current;
}

export function setPreferences(value: HarnessPreferences) {
  if (
    current.enabled === value.enabled &&
    current.turnUsageEnabled === value.turnUsageEnabled &&
    current.mobilePlacement === value.mobilePlacement
  )
    return;
  current = { ...value };
  for (const listener of listeners) listener(current);
}

export function subscribePreferences(listener: (value: HarnessPreferences) => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resetPreferences() {
  current = { ...DEFAULT_PREFERENCES };
  listeners.clear();
}
