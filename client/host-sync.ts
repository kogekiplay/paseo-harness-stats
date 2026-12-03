import { useLayoutEffect } from "react";
import type { PluginTheme } from "@getpaseo/plugin";
import { useSettings } from "@getpaseo/plugin/client";
import { preferences } from "../shared/preferences";
import { setPreferences } from "./preferences";
import { publishTheme } from "./theme-state";

/** Syncs host settings and optional theme from any mounted plugin surface. */
export function useHostSync(theme?: PluginTheme) {
  const settings = useSettings(preferences);
  const values = settings.status === "ready" ? settings.values : null;

  useLayoutEffect(() => {
    if (theme) publishTheme(theme);
  }, [theme]);

  useLayoutEffect(() => {
    if (values) setPreferences(values);
  }, [values]);

  return settings;
}
