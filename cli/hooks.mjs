#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const AGY_SOURCE_SCRIPT = path.join(PKG_ROOT, 'harnesses', 'antigravity', 'hooks', 'session-guard.py');

const SUPPORTED_HARNESSES = ['antigravity', 'claude', 'codex', 'gemini-cli'];

function readJsonSafe(filePath, fallback = {}) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJsonPretty(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

export function detectHarnesses(homeDir = os.homedir()) {
  const detected = [];
  if (fs.existsSync(path.join(homeDir, '.gemini', 'config')) || fs.existsSync(path.join(homeDir, '.gemini', 'antigravity-cli'))) {
    detected.push('antigravity');
  }
  if (fs.existsSync(path.join(homeDir, '.claude'))) {
    detected.push('claude');
  }
  if (fs.existsSync(path.join(homeDir, '.codex'))) {
    detected.push('codex');
  }
  if (fs.existsSync(path.join(homeDir, '.gemini', 'settings.json'))) {
    detected.push('gemini-cli');
  }
  return detected;
}

function antigravityPaths(homeDir) {
  const configDir = path.join(homeDir, '.gemini', 'config');
  const scriptPath = path.join(configDir, 'scripts', 'session-guard.py');
  const hooksJson = path.join(configDir, 'hooks.json');
  const command = `python3 ${scriptPath}`;
  return { configDir, scriptPath, hooksJson, command };
}

function isSessionGuardEntry(entry) {
  return Boolean(entry && typeof entry.command === 'string' && entry.command.includes('session-guard.py'));
}

function handleAntigravity(action, homeDir) {
  const { scriptPath, hooksJson, command } = antigravityPaths(homeDir);
  const sourceContent = fs.readFileSync(AGY_SOURCE_SCRIPT, 'utf8');

  if (action === 'install') {
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(scriptPath, sourceContent, { encoding: 'utf8', mode: 0o755 });
    try {
      fs.chmodSync(scriptPath, 0o755);
    } catch {}

    const cfg = readJsonSafe(hooksJson, {});
    if (!cfg.hooks || typeof cfg.hooks !== 'object') cfg.hooks = {};
    if (!Array.isArray(cfg.hooks.PreInvocation)) cfg.hooks.PreInvocation = [];

    const existingIdx = cfg.hooks.PreInvocation.findIndex(isSessionGuardEntry);
    const entry = { command, timeout: 5 };
    if (existingIdx >= 0) {
      cfg.hooks.PreInvocation[existingIdx] = entry;
    } else {
      cfg.hooks.PreInvocation.push(entry);
    }
    writeJsonPretty(hooksJson, cfg);
    return {
      harness: 'antigravity',
      ok: true,
      message: `installed session-guard.py -> ${scriptPath} and registered PreInvocation in ${hooksJson}`,
    };
  }

  if (action === 'check' || action === 'status') {
    const scriptExists = fs.existsSync(scriptPath);
    const scriptMatches = scriptExists && fs.readFileSync(scriptPath, 'utf8') === sourceContent;
    let hookRegistered = false;
    if (fs.existsSync(hooksJson)) {
      try {
        const cfg = readJsonSafe(hooksJson, {});
        const list = cfg?.hooks?.PreInvocation;
        hookRegistered = Array.isArray(list) && list.some(isSessionGuardEntry);
      } catch {
        hookRegistered = false;
      }
    }
    const ok = scriptMatches && hookRegistered;
    return {
      harness: 'antigravity',
      ok,
      scriptExists,
      scriptMatches,
      hookRegistered,
      message: ok
        ? `antigravity: session-guard.py installed and registered (${hooksJson})`
        : `antigravity: drift detected (scriptExists=${scriptExists}, scriptMatches=${scriptMatches}, hookRegistered=${hookRegistered})`,
    };
  }

  if (action === 'uninstall') {
    let removedScript = false;
    let removedEntry = false;
    if (fs.existsSync(scriptPath)) {
      fs.unlinkSync(scriptPath);
      removedScript = true;
    }
    if (fs.existsSync(hooksJson)) {
      const cfg = readJsonSafe(hooksJson, {});
      if (Array.isArray(cfg?.hooks?.PreInvocation)) {
        const before = cfg.hooks.PreInvocation.length;
        cfg.hooks.PreInvocation = cfg.hooks.PreInvocation.filter((e) => !isSessionGuardEntry(e));
        removedEntry = cfg.hooks.PreInvocation.length < before;
        writeJsonPretty(hooksJson, cfg);
      }
    }
    return {
      harness: 'antigravity',
      ok: true,
      removedScript,
      removedEntry,
      message: `antigravity: uninstalled session-guard.py (script=${removedScript}, hookEntry=${removedEntry})`,
    };
  }

  throw new Error(`Unknown action "${action}"`);
}

function handleGeminiCli(action, homeDir) {
  const settingsPath = path.join(homeDir, '.gemini', 'settings.json');
  if (action === 'install') {
    const cfg = readJsonSafe(settingsPath, {});
    if (!cfg.context || typeof cfg.context !== 'object') cfg.context = {};
    const cur = Array.isArray(cfg.context.fileName)
      ? cfg.context.fileName
      : typeof cfg.context.fileName === 'string'
        ? [cfg.context.fileName]
        : ['GEMINI.md'];
    if (!cur.includes('AGENTS.md')) {
      cfg.context.fileName = ['AGENTS.md', ...cur];
    }
    writeJsonPretty(settingsPath, cfg);
    return {
      harness: 'gemini-cli',
      ok: true,
      message: `gemini-cli: ensured context.fileName includes AGENTS.md in ${settingsPath}`,
    };
  }
  if (action === 'check' || action === 'status') {
    let hasAgents = false;
    if (fs.existsSync(settingsPath)) {
      try {
        const cfg = readJsonSafe(settingsPath, {});
        const fn = cfg?.context?.fileName;
        hasAgents = Array.isArray(fn) ? fn.includes('AGENTS.md') : fn === 'AGENTS.md';
      } catch {}
    }
    return {
      harness: 'gemini-cli',
      ok: hasAgents,
      message: hasAgents
        ? `gemini-cli: context.fileName includes AGENTS.md (${settingsPath})`
        : `gemini-cli: context.fileName missing AGENTS.md (${settingsPath})`,
    };
  }
  return {
    harness: 'gemini-cli',
    ok: true,
    message: `gemini-cli: no removable runtime hook scripts (settings.json preserved)`,
  };
}

function handleInformationalHarness(harness, action, homeDir) {
  const target =
    harness === 'claude'
      ? path.join(homeDir, '.claude', 'settings.json')
      : path.join(homeDir, '.codex', 'config.toml');
  const exists = fs.existsSync(target);
  return {
    harness,
    ok: true,
    message: `${harness}: ${action} — config ${exists ? 'present' : 'not found'} (${target}); see harnesses/${harness}/STANDARD.md`,
  };
}

export function runHooks(action = 'status', options = {}) {
  const homeDir = options.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const quiet = Boolean(options.quiet);
  const harnessArg = options.harness || (action === 'status' ? 'detect' : null);

  if (!['install', 'check', 'uninstall', 'status'].includes(action)) {
    throw new Error(`Unknown hooks action "${action}". Expected: install, check, uninstall, status`);
  }

  let targets;
  if (!harnessArg || harnessArg === 'detect') {
    targets = detectHarnesses(homeDir);
    if (targets.length === 0 && action === 'status') {
      const msg = `No supported harnesses detected under ${homeDir}`;
      if (!quiet) console.log(msg);
      return { ok: true, results: [], message: msg };
    }
    if (targets.length === 0) {
      throw new Error(`No harnesses detected under ${homeDir}. Specify --harness <${SUPPORTED_HARNESSES.join('|')}>.`);
    }
  } else {
    targets = harnessArg.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    for (const t of targets) {
      if (!SUPPORTED_HARNESSES.includes(t)) {
        throw new Error(`Unknown harness "${t}". Supported: ${SUPPORTED_HARNESSES.join(', ')}`);
      }
    }
  }

  const results = [];
  for (const h of targets) {
    let res;
    if (h === 'antigravity') {
      res = handleAntigravity(action, homeDir);
    } else if (h === 'gemini-cli') {
      res = handleGeminiCli(action, homeDir);
    } else {
      res = handleInformationalHarness(h, action, homeDir);
    }
    results.push(res);
    if (!quiet) console.log(res.message);
  }

  return {
    ok: results.every((r) => r.ok),
    results,
  };
}

export function parseHooksArgs(argv) {
  let action = 'status';
  let harness = null;
  let homeDir = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--harness' && i + 1 < argv.length) {
      harness = argv[++i];
    } else if (arg === '--home' && i + 1 < argv.length) {
      homeDir = argv[++i];
    } else if (arg === '-h' || arg === '--help') {
      return { help: true };
    } else if (!arg.startsWith('-')) {
      action = arg;
    }
  }
  return { action, harness, homeDir };
}

export function printHooksHelp() {
  console.log(`Usage: contextuate hooks <install|check|uninstall|status> [options]

Install, verify, or uninstall per-harness Contextuate v3 lifecycle hooks.

Options:
  --harness <name>   Target harness: antigravity, claude, codex, gemini-cli, or detect
  --home <dir>       Override home directory (useful for testing)
  -h, --help         Show this help`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const parsed = parseHooksArgs(process.argv.slice(2));
  if (parsed.help) {
    printHooksHelp();
    process.exit(0);
  }
  try {
    const res = runHooks(parsed.action, parsed);
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    console.error(`hooks error: ${err.message}`);
    process.exit(1);
  }
}
