import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useHostSync } from "./host-sync";

/** Receives the active host palette through a public surface; renders no sidebar row. */
export function ThemeBridge({ theme }: PluginSidebarItemProps) {
  useHostSync(theme);
  return null;
}
