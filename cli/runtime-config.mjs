import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');

export const CONFIG_VERSION = 1;
export const DEFAULT_UPDATE_INTERVAL_MIN = 1440; // 24 hours
export const MIN_UPDATE_INTERVAL_MIN = 10; // Hard floor to avoid slamming GitHub

export const DEFAULT_SESSION_GUARD_HOOK = Object.freeze({
  enabled: true,
  stages: Object.freeze({
    PreInvocation: true,
    PreToolUse: true,
  }),
  settings: Object.freeze({
    modelGuard: true,
    fanoutGuard: true,
    tamperGuard: true,
    staleCacheLargeThreadIdleMinutes: 60,
    staleCacheLargeThreadMinTokens: 150_000,
    staleCacheMediumThreadIdleMinutes: 120,
    staleCacheMediumThreadMinTokens: 80_000,
    contextNudgeTokens: 180_000,
    contextCeilingTokens: 250_000,
    contextCeilingStepTokens: 100_000,
  }),
});

export function getPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));
    return String(pkg.version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

export function getUserConfigPath(overridePath) {
  const envPath = (process.env.CONTEXTUATE_CONFIG_PATH || '').trim();
  if (overridePath) return overridePath;
  if (envPath) return envPath;
  return path.join(os.homedir(), '.contextuate', 'config.json');
}

export function clampUpdateInterval(minutes) {
  const num = Number(minutes);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_UPDATE_INTERVAL_MIN;
  return Math.max(MIN_UPDATE_INTERVAL_MIN, Math.trunc(num));
}

function defaultRuntime() {
  return {
    platform: process.platform,
    arch: process.arch,
    nodePath: process.execPath,
    nodeVersion: process.version,
    geminiConfigDir: path.join(os.homedir(), '.gemini', 'config'),
  };
}

export function loadUserConfig(configPath = getUserConfigPath()) {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw;
    }
  } catch {}
  return {};
}

function writeConfigAtomic(configPath, data) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, configPath);
}

/**
 * Ensure ~/.contextuate/config.json exists with current OS/runtime metadata,
 * default sessionGuard settings, and a clamped updateCheckIntervalMinutes (>= 10).
 */
export function ensureUserConfig(options = {}) {
  const configPath = getUserConfigPath(options.configPath);
  const existing = loadUserConfig(configPath);
  const prevUpdates =
    existing.updates && typeof existing.updates === 'object' && !Array.isArray(existing.updates)
      ? existing.updates
      : {};
  const prevHooks =
    existing.hooks && typeof existing.hooks === 'object' && !Array.isArray(existing.hooks)
      ? existing.hooks
      : {};
  const prevSg =
    prevHooks.sessionGuard &&
    typeof prevHooks.sessionGuard === 'object' &&
    !Array.isArray(prevHooks.sessionGuard)
      ? prevHooks.sessionGuard
      : {};
  const prevStages =
    prevSg.stages && typeof prevSg.stages === 'object' && !Array.isArray(prevSg.stages)
      ? prevSg.stages
      : {};
  const prevSettings =
    prevSg.settings && typeof prevSg.settings === 'object' && !Array.isArray(prevSg.settings)
      ? prevSg.settings
      : {};

  const clampedInterval = clampUpdateInterval(
    prevUpdates.intervalMinutes ?? DEFAULT_UPDATE_INTERVAL_MIN
  );

  const merged = {
    version: CONFIG_VERSION,
    installedVersion: getPackageVersion(),
    runtime: {
      ...defaultRuntime(),
      ...(existing.runtime && typeof existing.runtime === 'object' ? existing.runtime : {}),
      platform: process.platform,
      arch: process.arch,
      nodePath: process.execPath,
      nodeVersion: process.version,
    },
    updates: {
      enabled: prevUpdates.enabled !== false,
      intervalMinutes: clampedInterval,
      lastCheckedAt: prevUpdates.lastCheckedAt || null,
      latestVersion: prevUpdates.latestVersion || null,
    },
    hooks: {
      ...prevHooks,
      sessionGuard: {
        enabled: prevSg.enabled !== false,
        stages: {
          ...DEFAULT_SESSION_GUARD_HOOK.stages,
          ...prevStages,
        },
        settings: {
          ...DEFAULT_SESSION_GUARD_HOOK.settings,
          ...prevSettings,
        },
      },
    },
  };

  try {
    writeConfigAtomic(configPath, merged);
  } catch {}

  return { configPath, config: merged };
}

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

/**
 * Programmatic, zero-daemon update check throttled by ~/.contextuate/config.json.
 * Enforces a hard floor of MIN_UPDATE_INTERVAL_MIN (10 minutes) and auto-clamps
 * any lower user override on disk so GitHub is never slammed.
 */
export async function maybeCheckForUpdate(options = {}) {
  const currentVersion = options.currentVersion || getPackageVersion();
  const envOff = (process.env.CONTEXTUATE_NO_UPDATE_CHECK || '').trim().toLowerCase();
  if (envOff === '1' || envOff === 'true' || envOff === 'yes') {
    return { checked: false, reason: 'disabled-by-env', currentVersion, updateAvailable: false };
  }

  const configPath = getUserConfigPath(options.configPath);
  const existing = loadUserConfig(configPath);
  const updates =
    existing.updates && typeof existing.updates === 'object' ? { ...existing.updates } : {};

  if (updates.enabled === false) {
    return { checked: false, reason: 'disabled', currentVersion, updateAvailable: false };
  }

  const rawInterval = updates.intervalMinutes;
  const intervalMin = clampUpdateInterval(rawInterval ?? DEFAULT_UPDATE_INTERVAL_MIN);
  let clamped = false;
  if (rawInterval !== undefined && rawInterval !== intervalMin) {
    updates.intervalMinutes = intervalMin;
    clamped = true;
  }

  const nowMs = options.nowMs ?? Date.now();
  const lastMs = updates.lastCheckedAt ? Date.parse(updates.lastCheckedAt) : 0;
  const elapsedMin = lastMs > 0 && Number.isFinite(lastMs) ? (nowMs - lastMs) / 60_000 : Infinity;

  if (elapsedMin < intervalMin) {
    if (clamped) {
      try {
        writeConfigAtomic(configPath, { ...existing, updates });
      } catch {}
    }
    const latestVersion = updates.latestVersion || null;
    return {
      checked: false,
      clamped,
      reason: 'throttled',
      currentVersion,
      latestVersion,
      updateAvailable: Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0),
    };
  }

  const fetchLatest =
    options.fetchLatest ||
    (async () => {
      const repo = options.repo || 'esotech/contextuate';
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutMs || 2000);
      try {
        const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'contextuate-cli' },
          signal: controller.signal,
        });
        if (!res.ok) return null;
        const json = await res.json();
        return typeof json.tag_name === 'string' ? json.tag_name.replace(/^v/, '') : null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    });

  const latestVersion = await fetchLatest();
  updates.intervalMinutes = intervalMin;
  updates.lastCheckedAt = new Date(nowMs).toISOString();
  if (latestVersion) {
    updates.latestVersion = latestVersion;
  }

  try {
    writeConfigAtomic(configPath, {
      version: CONFIG_VERSION,
      ...existing,
      installedVersion: currentVersion,
      updates,
    });
  } catch {}

  return {
    checked: true,
    clamped,
    currentVersion,
    latestVersion: updates.latestVersion || null,
    updateAvailable: Boolean(
      updates.latestVersion && compareSemver(updates.latestVersion, currentVersion) > 0
    ),
  };
}
