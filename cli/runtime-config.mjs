import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeStampMode } from './conversation-titles.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const CLI_ENTRY = path.join(PKG_ROOT, 'cli', 'contextuate.mjs');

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
    forkGateGuard: true,
    emptySessionGuard: true,
    staleCacheMode: 'nudge',
    staleCacheLargeThreadIdleMinutes: 60,
    staleCacheLargeThreadMinTokens: 150_000,
    staleCacheMediumThreadIdleMinutes: 120,
    staleCacheMediumThreadMinTokens: 80_000,
    contextNudgeTokens: 180_000,
    contextCeilingMode: 'nudge',
    contextCeilingTokens: 250_000,
    contextCeilingStepTokens: 100_000,
    forkStampSourceDate: 'range',
    forkArchiveSource: false,
  }),
});

export const DEFAULT_FORKESTRATOR_CONFIG = Object.freeze({
  enabled: true,
  defaultGateMode: 'auto',
  maxPhases: 12,
  maxExpansionsPerPhase: 4,
  maxDynamicPhases: 6,
  defaultModel: 'gemini-4-neon-medium',
  defaultThinking: 'medium',
  snapshotHandoff: true,
  autoArchiveOnClose: false,
  stampTitlesOnClose: false,
  requireCleanGit: false,
  watchMode: 'off',
  watchIntervalSeconds: 15,
  watchTimeoutMinutes: 60,
  originTitleStatus: true,
  maxSummaryChars: 400,
});

export function getForkestratorDir(options = {}) {
  const explicit = (options.baseDir || process.env.CONTEXTUATE_FORKESTRATOR_DIR || '').trim();
  if (explicit) return path.resolve(explicit);
  const configPath = getUserConfigPath(options.configPath);
  return path.join(path.dirname(configPath), 'forkestrator');
}

export function getForkestratorConfig(options = {}) {
  const cfg = loadUserConfig(getUserConfigPath(options.configPath));
  const user =
    cfg.forkestrator && typeof cfg.forkestrator === 'object' && !Array.isArray(cfg.forkestrator)
      ? cfg.forkestrator
      : {};
  const gateMode = user.defaultGateMode === 'gated' ? 'gated' : DEFAULT_FORKESTRATOR_CONFIG.defaultGateMode;
  const maxPhasesRaw = Number(user.maxPhases);
  const maxPhases =
    Number.isFinite(maxPhasesRaw) && maxPhasesRaw >= 1
      ? Math.trunc(maxPhasesRaw)
      : DEFAULT_FORKESTRATOR_CONFIG.maxPhases;
  const maxExpansionsPerPhaseRaw = Number(user.maxExpansionsPerPhase);
  const maxExpansionsPerPhase =
    Number.isFinite(maxExpansionsPerPhaseRaw) && maxExpansionsPerPhaseRaw >= 1
      ? Math.trunc(maxExpansionsPerPhaseRaw)
      : DEFAULT_FORKESTRATOR_CONFIG.maxExpansionsPerPhase;
  const maxDynamicPhasesRaw = Number(user.maxDynamicPhases);
  const maxDynamicPhases =
    Number.isFinite(maxDynamicPhasesRaw) && maxDynamicPhasesRaw >= 1
      ? Math.trunc(maxDynamicPhasesRaw)
      : DEFAULT_FORKESTRATOR_CONFIG.maxDynamicPhases;
  const watchMode = user.watchMode === 'watch' ? 'watch' : DEFAULT_FORKESTRATOR_CONFIG.watchMode;
  const watchIntervalRaw = Number(user.watchIntervalSeconds);
  const watchIntervalSeconds =
    Number.isFinite(watchIntervalRaw) && watchIntervalRaw >= 2
      ? Math.trunc(watchIntervalRaw)
      : DEFAULT_FORKESTRATOR_CONFIG.watchIntervalSeconds;
  const watchTimeoutRaw = Number(user.watchTimeoutMinutes);
  const watchTimeoutMinutes =
    Number.isFinite(watchTimeoutRaw) && watchTimeoutRaw >= 1
      ? Math.trunc(watchTimeoutRaw)
      : DEFAULT_FORKESTRATOR_CONFIG.watchTimeoutMinutes;
  const maxSummaryRaw = Number(user.maxSummaryChars);
  const maxSummaryChars =
    Number.isFinite(maxSummaryRaw) && maxSummaryRaw >= 80
      ? Math.trunc(maxSummaryRaw)
      : DEFAULT_FORKESTRATOR_CONFIG.maxSummaryChars;
  return {
    enabled: user.enabled !== false,
    defaultGateMode: gateMode,
    maxPhases,
    maxExpansionsPerPhase,
    maxDynamicPhases,
    defaultModel:
      typeof user.defaultModel === 'string' && user.defaultModel.trim()
        ? user.defaultModel.trim()
        : DEFAULT_FORKESTRATOR_CONFIG.defaultModel,
    defaultThinking:
      typeof user.defaultThinking === 'string' && user.defaultThinking.trim()
        ? user.defaultThinking.trim()
        : DEFAULT_FORKESTRATOR_CONFIG.defaultThinking,
    snapshotHandoff: user.snapshotHandoff !== false,
    autoArchiveOnClose: user.autoArchiveOnClose === true,
    stampTitlesOnClose: user.stampTitlesOnClose === true,
    requireCleanGit: user.requireCleanGit === true,
    watchMode,
    watchIntervalSeconds,
    watchTimeoutMinutes,
    originTitleStatus: user.originTitleStatus !== false,
    maxSummaryChars,
  };
}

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

function defaultRuntime(binDir = path.join(os.homedir(), '.contextuate', 'bin')) {
  return {
    platform: process.platform,
    arch: process.arch,
    nodePath: process.execPath,
    nodeVersion: process.version,
    cliPath: CLI_ENTRY,
    binDir,
    geminiConfigDir: path.join(os.homedir(), '.gemini', 'config'),
  };
}

function shSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function cmdDoubleQuote(value) {
  return `"${String(value).replace(/%/g, '%%').replace(/"/g, '""')}"`;
}

function writeIfChanged(filePath, content, mode) {
  let existing = null;
  try {
    existing = fs.readFileSync(filePath, 'utf8');
  } catch {}
  if (existing !== content) {
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, content, 'utf8');
    if (typeof mode === 'number') {
      try {
        fs.chmodSync(tmpPath, mode);
      } catch {}
    }
    fs.renameSync(tmpPath, filePath);
  }
  if (typeof mode === 'number') {
    try {
      fs.chmodSync(filePath, mode);
    } catch {}
  }
}

/**
 * Maintain self-healing CLI launchers in ~/.contextuate/bin/ (ctxu8 + contextuate)
 * pinned to the active Node binary and cli/contextuate.mjs so non-login agent shells
 * can invoke contextuate deterministically without PATH or shell-profile lookup.
 *
 * - POSIX (Linux/macOS): executable 0755 `ctxu8` + `contextuate` in 0755 `binDir`.
 * - Windows: `ctxu8.cmd` + `contextuate.cmd` (cmd.exe & PowerShell) plus extensionless
 *   `ctxu8` + `contextuate` POSIX shims (Git Bash / MSYS2), matching npm's dual-shim layout.
 */
export function ensureCliShims(
  binDir,
  {
    nodePath = process.execPath,
    cliPath = CLI_ENTRY,
    platform = process.platform,
  } = {}
) {
  fs.mkdirSync(binDir, { recursive: true, mode: 0o755 });
  if (platform !== 'win32') {
    try {
      fs.chmodSync(binDir, 0o755);
    } catch {}
  }

  const names = ['ctxu8', 'contextuate'];
  const shims = [];

  if (platform === 'win32') {
    const cmdContent = `@echo off\r\nsetlocal\r\n${cmdDoubleQuote(nodePath)} ${cmdDoubleQuote(cliPath)} %*\r\nexit /b %ERRORLEVEL%\r\n`;
    const posixNode = String(nodePath).replace(/\\/g, '/');
    const posixCli = String(cliPath).replace(/\\/g, '/');
    const shContent = `#!/bin/sh\n# Managed by @esotech/contextuate — do not edit manually\nexec ${shSingleQuote(posixNode)} ${shSingleQuote(posixCli)} "$@"\n`;
    for (const name of names) {
      const cmdTarget = path.join(binDir, `${name}.cmd`);
      writeIfChanged(cmdTarget, cmdContent);
      shims.push(cmdTarget);

      const shTarget = path.join(binDir, name);
      writeIfChanged(shTarget, shContent, 0o755);
      shims.push(shTarget);
    }
  } else {
    const content = `#!/bin/sh\n# Managed by @esotech/contextuate — do not edit manually\nexec ${shSingleQuote(nodePath)} ${shSingleQuote(cliPath)} "$@"\n`;
    for (const name of names) {
      const target = path.join(binDir, name);
      writeIfChanged(target, content, 0o755);
      shims.push(target);
    }
  }

  return { binDir, shims };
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
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${configPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, configPath);
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
      fs.chmodSync(configPath, 0o600);
    } catch {}
  }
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
  const prevFork =
    existing.forkestrator &&
    typeof existing.forkestrator === 'object' &&
    !Array.isArray(existing.forkestrator)
      ? existing.forkestrator
      : {};

  const clampedInterval = clampUpdateInterval(
    prevUpdates.intervalMinutes ?? DEFAULT_UPDATE_INTERVAL_MIN
  );
  const binDir = path.join(path.dirname(configPath), 'bin');

  const merged = {
    version: CONFIG_VERSION,
    installedVersion: getPackageVersion(),
    runtime: {
      ...defaultRuntime(binDir),
      ...(existing.runtime && typeof existing.runtime === 'object' ? existing.runtime : {}),
      platform: process.platform,
      arch: process.arch,
      nodePath: process.execPath,
      nodeVersion: process.version,
      cliPath: CLI_ENTRY,
      binDir,
    },
    updates: {
      enabled: prevUpdates.enabled !== false,
      autoUpdate: prevUpdates.autoUpdate === true,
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
          forkStampSourceDate: normalizeStampMode(
            prevSettings.forkStampSourceDate,
            DEFAULT_SESSION_GUARD_HOOK.settings.forkStampSourceDate
          ),
          forkArchiveSource: prevSettings.forkArchiveSource === true,
        },
      },
    },
    forkestrator: {
      ...DEFAULT_FORKESTRATOR_CONFIG,
      ...prevFork,
      enabled: prevFork.enabled !== false,
      defaultGateMode: prevFork.defaultGateMode === 'gated' ? 'gated' : DEFAULT_FORKESTRATOR_CONFIG.defaultGateMode,
      maxPhases:
        Number.isFinite(Number(prevFork.maxPhases)) && Number(prevFork.maxPhases) >= 1
          ? Math.trunc(Number(prevFork.maxPhases))
          : DEFAULT_FORKESTRATOR_CONFIG.maxPhases,
      maxExpansionsPerPhase:
        Number.isFinite(Number(prevFork.maxExpansionsPerPhase)) &&
        Number(prevFork.maxExpansionsPerPhase) >= 1
          ? Math.trunc(Number(prevFork.maxExpansionsPerPhase))
          : DEFAULT_FORKESTRATOR_CONFIG.maxExpansionsPerPhase,
      maxDynamicPhases:
        Number.isFinite(Number(prevFork.maxDynamicPhases)) && Number(prevFork.maxDynamicPhases) >= 1
          ? Math.trunc(Number(prevFork.maxDynamicPhases))
          : DEFAULT_FORKESTRATOR_CONFIG.maxDynamicPhases,
      snapshotHandoff: prevFork.snapshotHandoff !== false,
      autoArchiveOnClose: prevFork.autoArchiveOnClose === true,
      stampTitlesOnClose: prevFork.stampTitlesOnClose === true,
      requireCleanGit: prevFork.requireCleanGit === true,
      watchMode: prevFork.watchMode === 'watch' ? 'watch' : DEFAULT_FORKESTRATOR_CONFIG.watchMode,
      watchIntervalSeconds:
        Number.isFinite(Number(prevFork.watchIntervalSeconds)) && Number(prevFork.watchIntervalSeconds) >= 2
          ? Math.trunc(Number(prevFork.watchIntervalSeconds))
          : DEFAULT_FORKESTRATOR_CONFIG.watchIntervalSeconds,
      watchTimeoutMinutes:
        Number.isFinite(Number(prevFork.watchTimeoutMinutes)) && Number(prevFork.watchTimeoutMinutes) >= 1
          ? Math.trunc(Number(prevFork.watchTimeoutMinutes))
          : DEFAULT_FORKESTRATOR_CONFIG.watchTimeoutMinutes,
      originTitleStatus: prevFork.originTitleStatus !== false,
      maxSummaryChars:
        Number.isFinite(Number(prevFork.maxSummaryChars)) && Number(prevFork.maxSummaryChars) >= 80
          ? Math.trunc(Number(prevFork.maxSummaryChars))
          : DEFAULT_FORKESTRATOR_CONFIG.maxSummaryChars,
    },
  };

  try {
    writeConfigAtomic(configPath, merged);
    writeConfigReadme(path.join(path.dirname(configPath), 'README.md'));
    ensureCliShims(binDir, {
      nodePath: process.execPath,
      cliPath: CLI_ENTRY,
      platform: process.platform,
    });
  } catch {}

  return { configPath, config: merged };
}

function writeConfigReadme(readmePath) {
  const content = `# Contextuate User Config (\`~/.contextuate/config.json\`)

Generated automatically by \`contextuate\`. Edit with \`contextuate config <show|get|set|enable|disable>\`
(never hand-add comments to \`config.json\` — it must stay valid JSON).

## Sections

- \`runtime\` — Auto-detected OS (\`platform\`, \`arch\`), pinned \`nodePath\`, \`cliPath\`, \`binDir\` (self-healing launchers at \`~/.contextuate/bin/{ctxu8,contextuate}\`), and \`geminiConfigDir\`.
- \`updates\`
  - \`enabled\` (\`true\`) — Check for newer releases (notification only).
  - \`autoUpdate\` (\`false\`) — Never silently auto-apply CLI/skill updates unless explicitly enabled.
  - \`intervalMinutes\` (\`1440\`, min \`10\`) — Update-check throttle window (clamped >= 10m).
- \`hooks.sessionGuard\`
  - \`enabled\` (\`true\`) — Master switch for the Antigravity session guard.
  - \`stages.PreInvocation\` (\`true\`) — Turn-1 Carbon guard, \`/teamwork\`/\`/swarm\` guard, stale-cache, context ceiling, \`!fork <id>\`.
  - \`stages.PreToolUse\` (\`true\`) — Blocks Carbon inheritance/fan-out in \`invoke_subagent\`/\`swarm\` and subagent tampering.
  - \`settings.modelGuard\` (\`true\`) — Guard Carbon Medium/High/XHigh on main thread without \`/gemini-orchestrator\` (persisted per thread once \`gemini-orchestrator\` is active).
  - \`settings.fanoutGuard\` (\`true\`) — Guard \`/teamwork\`, \`/swarm\` without active \`gemini-orchestrator\`, and Carbon inheritance in \`PreToolUse\`.
  - \`settings.tamperGuard\` (\`true\`) — Block subagents/swarm workers from modifying guard files, config, or running \`contextuate config\`.
  - \`settings.forkGateGuard\` (\`true\`) — Enforce read-only Brief & Wait during Turn 1 of \`gated\` Forkestrator phases (blocking mutating tools until the user replies) and auto-recover any legacy pending prompts.
  - \`settings.emptySessionGuard\` (\`true\`) — Block \`ctxu8 agy conversation create\` (and inline \`CreateConversation\` requests) that omit a prompt unless \`--allow-empty\` is explicitly passed.
  - \`settings.staleCacheMode\` (\`"nudge"\` | \`"block"\`, default \`"nudge"\`) — Non-blocking banner or hard-stop when prompt cache goes stale.
  - \`settings.staleCacheLargeThreadIdleMinutes\` (\`60\`) / \`staleCacheLargeThreadMinTokens\` (\`150000\`) — Set either to \`0\` to disable.
  - \`settings.staleCacheMediumThreadIdleMinutes\` (\`120\`) / \`staleCacheMediumThreadMinTokens\` (\`80000\`) — Set either to \`0\` to disable.
  - \`settings.contextNudgeTokens\` (\`180000\`) — Set to \`0\` to disable.
  - \`settings.contextCeilingMode\` (\`"nudge"\` | \`"block"\`, default \`"nudge"\`) — Non-blocking checkpoint banner or hard-stop at ceiling bands.
  - \`settings.contextCeilingTokens\` (\`250000\`) / \`contextCeilingStepTokens\` (\`100000\`) — Set \`contextCeilingTokens\` to \`0\` to disable.
  - \`settings.forkStampSourceDate\` (\`"range"\` | \`"last"\` | \`"created"\` | \`"off"\`, default \`"range"\`) — Date-stamp retired source conversation titles and carry the clean base title onto fresh \`!fork\` rollover threads.
  - \`settings.forkArchiveSource\` (\`false\`) — Also pass \`--archive\` when stamping retired \`!fork\` source threads (pinned threads are preserved).
- \`forkestrator\`
  - \`enabled\` (\`true\`) — Enable \`ctxu8 agy fork\` phased orchestration and session-start status tracking.
  - \`defaultGateMode\` (\`"auto"\` | \`"gated"\`, default \`"auto"\`) — \`"auto"\` executes the next phase immediately; \`"gated"\` spawns a read-only Brief & Wait turn that summarizes \`handoff.md\` in chat and pauses for human approval before executing.
  - \`maxPhases\` (\`12\`) — Hard safety ceiling on phases per forkestration group.
  - \`maxExpansionsPerPhase\` (\`4\`) — Maximum dynamic sub-phases a single static phase may insert via \`ctxu8 agy fork expand\`.
  - \`maxDynamicPhases\` (\`6\`) — Maximum total dynamic sub-phases across a forkestration group.
  - \`defaultModel\` (\`"gemini-4-neon-medium"\`) / \`defaultThinking\` (\`"medium"\`) — Default model & thinking level for spawned phases.
  - \`snapshotHandoff\` (\`true\`) — Snapshot \`artifacts/handoff.md\` into \`sessions/<NN>-<id>.handoff.md\` at every phase transition.
  - \`autoArchiveOnClose\` (\`false\`) — Archive completed AGY phase conversations automatically on \`ctxu8 agy fork close\`.
  - \`stampTitlesOnClose\` (\`false\`) — Date-stamp completed AGY phase conversation titles automatically on \`ctxu8 agy fork close\`.
  - \`requireCleanGit\` (\`false\`) — Require clean \`git status\` before \`ctxu8 agy fork next\` spawns the next phase.
  - \`watchMode\` (\`"off"\` | \`"watch"\`, default \`"off"\`) — Optional Control Center watcher mode on Phase 0 (\`ctxu8 agy fork watch\`).
  - \`watchIntervalSeconds\` (\`15\`, min \`2\`) — Poll interval in seconds for \`ctxu8 agy fork watch\`.
  - \`watchTimeoutMinutes\` (\`60\`, min \`1\`) — Safety timeout in minutes for a single \`ctxu8 agy fork watch\` invocation.
  - \`originTitleStatus\` (\`true\`) — Keep Phase 0 (Origin) conversation title synced with live status badges (\`▶ P<k>\`, \`⏸ P<k>\`, \`✖ P<k>\`, \`⏹ P<k>\`, \`✓\`).
  - \`maxSummaryChars\` (\`400\`, min \`80\`) — Compact character cap for per-phase summaries stored in \`manifest.json\`.
`;
  try {
    fs.mkdirSync(path.dirname(readmePath), { recursive: true });
    fs.writeFileSync(readmePath, content, 'utf8');
  } catch {}
}

export function printConfigHelp() {
  console.log(`Usage: contextuate config <show|get|set|enable|disable> [key] [value]

Examples:
  contextuate config show
  contextuate config get hooks.sessionGuard.settings.modelGuard
  contextuate config disable hooks.sessionGuard.settings.modelGuard
  contextuate config enable hooks.sessionGuard.settings.modelGuard
  contextuate config set updates.intervalMinutes 60`);
}

export function parseConfigArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
    return { help: true };
  }
  const action = String(args[0] || '').toLowerCase();
  return {
    help: false,
    action,
    key: args[1] || '',
    value: args[2],
    json: args.includes('--json'),
  };
}

function getNested(obj, dotPath) {
  return dotPath.split('.').reduce((acc, k) => (acc && typeof acc === 'object' ? acc[k] : undefined), obj);
}

function setNested(obj, dotPath, val) {
  const parts = dotPath.split('.').filter(Boolean);
  if (parts.length === 0) return false;
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (!cur[k] || typeof cur[k] !== 'object' || Array.isArray(cur[k])) cur[k] = {};
    cur = cur[k];
  }
  cur[parts[parts.length - 1]] = val;
  return true;
}

function coerceValue(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+$/.test(String(raw))) return Number.parseInt(raw, 10);
  return raw;
}

export function runConfig(parsed, options = {}) {
  const { configPath, config } = ensureUserConfig({ configPath: options.configPath });
  const { action, key, value } = parsed;

  if (action === 'show') {
    if (!options.silent) console.log(JSON.stringify(config, null, 2));
    return { ok: true, configPath, config };
  }
  if (action === 'get') {
    if (!key) return { ok: false, error: 'Missing key for `config get <key>`.' };
    const found = getNested(config, key);
    if (!options.silent) console.log(JSON.stringify(found));
    return { ok: found !== undefined, key, value: found };
  }
  if (action === 'enable' || action === 'disable' || action === 'set') {
    if (!key) return { ok: false, error: `Missing key for \`config ${action} <key>\`.` };
    const nextVal =
      action === 'enable' ? true : action === 'disable' ? false : coerceValue(value);
    if (action === 'set' && value === undefined) {
      return { ok: false, error: 'Missing value for `config set <key> <value>`.' };
    }
    if (key === 'hooks.sessionGuard.settings.forkStampSourceDate') {
      try {
        setNested(config, key, normalizeStampMode(nextVal, 'range', { strict: true }));
      } catch (err) {
        return { ok: false, error: err.message };
      }
    } else {
      setNested(config, key, nextVal);
    }
    if (key === 'updates.intervalMinutes') {
      config.updates.intervalMinutes = clampUpdateInterval(config.updates.intervalMinutes);
    }
    writeConfigAtomic(configPath, config);
    const saved = getNested(config, key);
    if (!options.silent) console.log(`${key} = ${JSON.stringify(saved)}`);
    return { ok: true, configPath, key, value: saved };
  }
  return { ok: false, error: `Unknown config action "${action}". Use show, get, set, enable, or disable.` };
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
