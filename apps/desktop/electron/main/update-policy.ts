import type { UpdateMode, UpdatePreference } from "@pi-desktop/shared";

export type WindowsDistribution = "installed" | "zip" | "portable";

export function supportsAutomaticUpdates(
  platform: NodeJS.Platform,
  isPackaged: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isPackaged) return false;
  if (platform === "win32" || platform === "darwin") return true;
  return platform === "linux" && Boolean(env.APPIMAGE);
}

export function resolveDefaultUpdatePreference(
  platform: NodeJS.Platform,
  isPackaged: boolean,
  env: NodeJS.ProcessEnv = process.env,
  distribution?: WindowsDistribution,
): UpdatePreference {
  if (!supportsAutomaticUpdates(platform, isPackaged, env)) return "manual";
  if (
    platform === "win32" &&
    (Boolean(env.PORTABLE_EXECUTABLE_FILE) || distribution === "zip" || distribution === "portable")
  ) {
    return "manual";
  }
  return "automatic";
}

export function resolveStoredUpdatePreference(
  value: unknown,
  fallback: UpdatePreference,
): UpdatePreference {
  return value === "automatic" || value === "manual" ? value : fallback;
}

export function resolveEffectiveUpdatePreference(
  preference: UpdatePreference,
  automaticSupported: boolean,
): UpdatePreference {
  return automaticSupported ? preference : "manual";
}

export function resolveUpdateMode(
  platform: NodeJS.Platform,
  isPackaged: boolean,
  env: NodeJS.ProcessEnv = process.env,
  distribution?: WindowsDistribution,
  preference?: UpdatePreference,
): UpdateMode {
  if (!isPackaged) return "disabled";
  if (!supportsAutomaticUpdates(platform, isPackaged, env)) return "manual";
  const selected =
    preference ??
    resolveDefaultUpdatePreference(platform, isPackaged, env, distribution);
  return selected === "automatic" ? "in-app" : "manual";
}

/**
 * Deployment policy: this installation is maintained by rebuilding and swapping
 * `resources/app.asar` from source (see PUBLISHING.md). An upstream installer
 * would replace that bundle, so installing an update is refused outright while
 * feed checks keep reporting a newer version.
 *
 * Escape hatch for a deliberate agent-driven update: set `PI_DESKTOP_ALLOW_APP_UPDATE=1`
 * in the environment the app is launched with. Anything else — including an
 * unset or empty value — keeps the block on.
 */
export const APP_UPDATE_ALLOW_ENV = "PI_DESKTOP_ALLOW_APP_UPDATE";

export function isAppUpdateInstallBlocked(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env[APP_UPDATE_ALLOW_ENV] !== "1";
}

/**
 * Delivery mode after the deployment install policy. The block never hides a
 * newer version: `manual` still checks the feed and reports it, it only removes
 * every path that can replace the installed bundle.
 */
export function resolveUpdateModeWithInstallPolicy(
  platform: NodeJS.Platform,
  isPackaged: boolean,
  env: NodeJS.ProcessEnv = process.env,
  distribution?: WindowsDistribution,
  preference?: UpdatePreference,
  installBlocked: boolean = isAppUpdateInstallBlocked(env),
): UpdateMode {
  const mode = resolveUpdateMode(platform, isPackaged, env, distribution, preference);
  return installBlocked && mode === "in-app" ? "manual" : mode;
}
