import { useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsRow,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import type { HarnessPreferences } from "../shared/preferences";
import { useHostSync } from "./host-sync";
import { messages } from "./messages";
import { setPreferences } from "./preferences";

export function HarnessSettings(props?: Partial<PluginSurfaceProps>) {
  const settings = useHostSync(props?.theme);
  const { t } = useTranslation(messages);
  async function save(patch: Partial<HarnessPreferences>) {
    if (settings.status !== "ready" || settings.saving) return;
    const values = { ...settings.values, ...patch };
    const saved = await settings.save(values, settings.revision);
    if (saved !== false) setPreferences(values);
  }
  return (
    <SettingsCard>
      {settings.status === "ready" ? (
        <>
          <SettingsSwitch
            label={t("settingsEnabled")}
            hint={t("settingsEnabledHint")}
            value={settings.values.enabled}
            disabled={settings.saving}
            onValueChange={(value) => {
              void save({ enabled: value });
            }}
            testID="harness-stats-enabled"
          />
          <SettingsSwitch
            label={t("settingsTurnUsageEnabled")}
            hint={t("settingsTurnUsageEnabledHint")}
            value={settings.values.turnUsageEnabled}
            disabled={settings.saving}
            onValueChange={(value) => {
              void save({ turnUsageEnabled: value });
            }}
            testID="harness-stats-turn-usage-enabled"
          />
          <SettingsSelect
            label={t("settingsMobilePlacement")}
            hint={t("settingsMobilePlacementHint")}
            value={settings.values.mobilePlacement}
            disabled={settings.saving}
            options={[
              { value: "footer", label: t("settingsFooter") },
              { value: "track", label: t("settingsTrack") },
            ]}
            onValueChange={(value) => {
              void save({ mobilePlacement: value });
            }}
            testID="harness-stats-mobile-placement"
          />
        </>
      ) : (
        <SettingsRow
          label={settings.status === "loading" ? t("loading") : t("unavailable")}
          error={settings.status === "loading" ? undefined : settings.error}
        />
      )}
      {settings.saveError ? (
        <SettingsRow label={t("settingsUnsaved")} error={settings.saveError} />
      ) : null}
    </SettingsCard>
  );
}
