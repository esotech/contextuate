#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureUserConfig, getPackageVersion } from './runtime-config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const AGY_SOURCE_SCRIPT = path.join(PKG_ROOT, 'harnesses', 'antigravity', 'hooks', 'session-guard.mjs');
const AGY_SKILLS_SOURCE_DIR = path.join(PKG_ROOT, 'harnesses', 'antigravity', 'skills');
const AGY_GROUP_NAME = 'session-guard';
export const SKILL_MARKER_FILE = '.contextuate-managed.json';
const SKILL_MANAGED_BY = '@esotech/contextuate';

const SUPPORTED_HARNESSES = ['antigravity', 'claude', 'codex'];

function readJsonSafe(filePath, fallback = {}) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJsonPretty(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function quoteIfNeeded(value) {
  return /\s/.test(value) ? `"${value}"` : value;
}

const POSIX_SYSTEM_PATH = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function isNodeInNonInteractivePath({ env, execPath = process.execPath } = {}) {
  try {
    if (process.platform === 'win32') {
      const systemRoot = process.env.SystemRoot || 'C:\\Windows';
      const whereExe = path.join(systemRoot, 'System32', 'where.exe');
      const defaultPathext = process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD';
      const winSystemPath = `${path.join(systemRoot, 'System32')};${systemRoot}`;
      const probeEnv = env
        ? { PATHEXT: defaultPathext, ...env }
        : { PATH: winSystemPath, PATHEXT: defaultPathext };
      const out = execFileSync(whereExe, ['$PATH:node'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
        encoding: 'utf8',
        env: probeEnv,
      });
      const first = (out || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (!first) return false;
      return safeRealpath(first).toLowerCase() === safeRealpath(execPath).toLowerCase();
    }
    // Probe with a minimal system PATH instead of inheriting the caller's
    // interactive shell PATH (nvm/fnm/volta/asdf/mise shims are absent in
    // GUI/daemon non-interactive hook runners). Also verify the system `node`
    // matches the active `execPath` so version-manager installs pin their own
    // Node binary rather than accidentally hitting a different system Node.
    const probeEnv = env || { PATH: POSIX_SYSTEM_PATH };
    const out = execFileSync('/bin/sh', ['-c', 'command -v node'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
      encoding: 'utf8',
      env: probeEnv,
    });
    const resolved = (out || '').trim();
    if (!resolved) return false;
    return safeRealpath(resolved) === safeRealpath(execPath);
  } catch {
    return false;
  }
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
  return detected;
}

export function antigravityPaths(
  homeDir,
  {
    isDefaultHome = false,
    nodeInPath = true,
    platform = process.platform,
    execPath = process.execPath,
  } = {}
) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const configDir = pathMod.join(homeDir, '.gemini', 'config');
  const scriptPath = pathMod.join(configDir, 'scripts', 'session-guard.mjs');
  const legacyScriptPath = pathMod.join(configDir, 'scripts', 'session-guard.py');
  const hooksJson = pathMod.join(configDir, 'hooks.json');
  const skillsDir = pathMod.join(configDir, 'skills');
  const nodeBin = nodeInPath ? 'node' : quoteIfNeeded(execPath);
  // cmd.exe on Windows does not expand `~` in arguments, so always emit a
  // quoted absolute script path on win32 even when installing to default home.
  const scriptRef =
    isDefaultHome && platform !== 'win32'
      ? '~/.gemini/config/scripts/session-guard.mjs'
      : `"${scriptPath}"`;
  // Under raw Windows `cmd /c <command>`, a command starting AND ending with `"`
  // has its outer quotes stripped by cmd.exe. Prefixing `call ` prevents quote
  // stripping under both raw `cmd /c` and `cmd /d /s /c`.
  const rawCommand = `${nodeBin} ${scriptRef}`;
  const command =
    platform === 'win32' && nodeBin.startsWith('"') && scriptRef.endsWith('"')
      ? `call ${rawCommand}`
      : rawCommand;
  return { configDir, scriptPath, legacyScriptPath, hooksJson, skillsDir, command };
}

function isAnySessionGuardEntry(entry) {
  return Boolean(entry && typeof entry.command === 'string' && /session-guard\.(mjs|py)\b/.test(entry.command));
}

function isCurrentSessionGuardEntry(entry) {
  return Boolean(
    entry &&
      entry.type === 'command' &&
      typeof entry.command === 'string' &&
      entry.command.includes('session-guard.mjs')
  );
}

function removeLegacyHooksWrapperEntries(cfg) {
  if (!cfg || typeof cfg !== 'object' || !cfg.hooks || typeof cfg.hooks !== 'object') {
    return false;
  }
  if (!Array.isArray(cfg.hooks.PreInvocation)) {
    return false;
  }
  const before = cfg.hooks.PreInvocation.length;
  cfg.hooks.PreInvocation = cfg.hooks.PreInvocation.filter((e) => !isAnySessionGuardEntry(e));
  const removed = cfg.hooks.PreInvocation.length < before;
  if (removed && cfg.hooks.PreInvocation.length === 0) {
    delete cfg.hooks.PreInvocation;
    if (Object.keys(cfg.hooks).length === 0) {
      delete cfg.hooks;
    }
  }
  return removed;
}

export function listBundledAntigravitySkills(sourceDir = AGY_SKILLS_SOURCE_DIR) {
  if (!fs.existsSync(sourceDir)) return [];
  return fs
    .readdirSync(sourceDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(sourceDir, entry.name, 'SKILL.md')))
    .map((entry) => entry.name)
    .sort();
}

function readSkillMarker(dirPath) {
  const markerPath = path.join(dirPath, SKILL_MARKER_FILE);
  try {
    const data = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (data && typeof data === 'object' && data.managedBy === SKILL_MANAGED_BY) {
      return data;
    }
  } catch {}
  return null;
}

function isContextuateSkillTarget(targetPath, skillId) {
  const normalized = String(targetPath || '').replace(/\\/g, '/');
  const expectedSuffix = `/harnesses/antigravity/skills/${skillId}`;
  return normalized.endsWith(expectedSuffix) || normalized === expectedSuffix.slice(1);
}

function inspectSkillDestination(destDir, skillId) {
  let lstat;
  try {
    lstat = fs.lstatSync(destDir);
  } catch {
    return { exists: false, kind: 'missing', managed: false };
  }

  if (lstat.isSymbolicLink()) {
    let linkTarget = '';
    try {
      linkTarget = fs.readlinkSync(destDir);
    } catch {}
    if (!fs.existsSync(destDir)) {
      return { exists: true, kind: 'dangling-symlink', managed: true, linkTarget };
    }
    const resolved = safeRealpath(destDir);
    const managed =
      isContextuateSkillTarget(linkTarget, skillId) ||
      isContextuateSkillTarget(resolved, skillId) ||
      Boolean(readSkillMarker(destDir));
    return {
      exists: true,
      kind: managed ? 'managed-symlink' : 'unmanaged-symlink',
      managed,
      linkTarget,
    };
  }

  if (lstat.isDirectory()) {
    const marker = readSkillMarker(destDir);
    return {
      exists: true,
      kind: marker ? 'managed-dir' : 'unmanaged-dir',
      managed: Boolean(marker),
      marker,
    };
  }

  return { exists: true, kind: 'unmanaged-file', managed: false };
}

function listRelativeFiles(rootDir, { ignore = new Set(), prefix = '' } = {}) {
  const out = [];
  const entries = fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (ignore.has(entry.name)) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listRelativeFiles(full, { ignore, prefix: rel }));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function skillContentMatches(srcDir, destDir) {
  try {
    const ignore = new Set([SKILL_MARKER_FILE]);
    const srcFiles = listRelativeFiles(srcDir, { ignore });
    const destFiles = listRelativeFiles(destDir, { ignore });
    if (srcFiles.length !== destFiles.length) return false;
    for (let i = 0; i < srcFiles.length; i++) {
      if (srcFiles[i] !== destFiles[i]) return false;
      const srcBuf = fs.readFileSync(path.join(srcDir, srcFiles[i]));
      const destBuf = fs.readFileSync(path.join(destDir, destFiles[i]));
      if (Buffer.compare(srcBuf, destBuf) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function syncBundledAntigravitySkills(
  skillsDir,
  { sourceDir = AGY_SKILLS_SOURCE_DIR, version = getPackageVersion() } = {}
) {
  const skillIds = listBundledAntigravitySkills(sourceDir);
  const installed = [];
  const replacedSymlinks = [];
  const skippedUnmanaged = [];
  const warnings = [];

  fs.mkdirSync(skillsDir, { recursive: true });

  for (const skillId of skillIds) {
    const srcDir = path.join(sourceDir, skillId);
    const destDir = path.join(skillsDir, skillId);
    const info = inspectSkillDestination(destDir, skillId);

    if (info.exists && !info.managed) {
      skippedUnmanaged.push(skillId);
      warnings.push(
        `skipped unmanaged skill "${skillId}" at ${destDir} (missing ${SKILL_MARKER_FILE})`
      );
      continue;
    }

    if (info.kind === 'dangling-symlink' || info.kind === 'managed-symlink') {
      fs.unlinkSync(destDir);
      replacedSymlinks.push(skillId);
    } else if (info.kind === 'managed-dir') {
      fs.rmSync(destDir, { recursive: true, force: true });
    }

    fs.cpSync(srcDir, destDir, { recursive: true });
    writeJsonPretty(path.join(destDir, SKILL_MARKER_FILE), {
      managedBy: SKILL_MANAGED_BY,
      skill: skillId,
      version,
    });
    installed.push(skillId);
  }

  return {
    skillsDir,
    bundled: skillIds,
    installed,
    replacedSymlinks,
    skippedUnmanaged,
    warnings,
  };
}

export function checkBundledAntigravitySkills(skillsDir, { sourceDir = AGY_SKILLS_SOURCE_DIR } = {}) {
  const skillIds = listBundledAntigravitySkills(sourceDir);
  const current = [];
  const missing = [];
  const drifted = [];
  const unmanaged = [];
  const warnings = [];

  for (const skillId of skillIds) {
    const srcDir = path.join(sourceDir, skillId);
    const destDir = path.join(skillsDir, skillId);
    const info = inspectSkillDestination(destDir, skillId);

    if (info.kind === 'missing' || info.kind === 'dangling-symlink') {
      missing.push(skillId);
    } else if (!info.managed) {
      unmanaged.push(skillId);
      warnings.push(`unmanaged skill "${skillId}" present at ${destDir} (not managed by Contextuate)`);
    } else if (skillContentMatches(srcDir, destDir)) {
      current.push(skillId);
    } else {
      drifted.push(skillId);
    }
  }

  return {
    ok: missing.length === 0 && drifted.length === 0,
    skillsDir,
    bundled: skillIds,
    current,
    missing,
    drifted,
    unmanaged,
    warnings,
  };
}

export function uninstallBundledAntigravitySkills(skillsDir, { sourceDir = AGY_SKILLS_SOURCE_DIR } = {}) {
  const skillIds = listBundledAntigravitySkills(sourceDir);
  const removed = [];
  const preservedUnmanaged = [];

  for (const skillId of skillIds) {
    const destDir = path.join(skillsDir, skillId);
    const info = inspectSkillDestination(destDir, skillId);
    if (!info.exists) continue;
    if (info.kind === 'managed-dir') {
      fs.rmSync(destDir, { recursive: true, force: true });
      removed.push(skillId);
    } else if (info.kind === 'managed-symlink' || info.kind === 'dangling-symlink') {
      fs.unlinkSync(destDir);
      removed.push(skillId);
    } else {
      preservedUnmanaged.push(skillId);
    }
  }

  return {
    skillsDir,
    removed,
    preservedUnmanaged,
  };
}

export function resyncInstalledAntigravityHooks({
  homeDir = os.homedir(),
  quiet = true,
  checkNodePath = isNodeInNonInteractivePath,
} = {}) {
  const { scriptPath } = antigravityPaths(homeDir, {
    isDefaultHome: path.resolve(homeDir) === path.resolve(os.homedir()),
  });
  if (!fs.existsSync(scriptPath)) {
    return { skipped: true, ok: true, reason: 'not-installed' };
  }
  return runHooks('install', {
    harness: 'antigravity',
    homeDir,
    quiet,
    checkNodePath,
  });
}

function handleAntigravity(action, homeDir, { isDefaultHome = false, checkNodePath = isNodeInNonInteractivePath } = {}) {
  const nodeInPath = checkNodePath();
  const { scriptPath, legacyScriptPath, hooksJson, skillsDir, command } = antigravityPaths(homeDir, {
    isDefaultHome,
    nodeInPath,
  });
  const userConfigOpts = isDefaultHome
    ? {}
    : { configPath: path.join(homeDir, '.contextuate', 'config.json') };
  const sourceContent = fs.readFileSync(AGY_SOURCE_SCRIPT, 'utf8');
  const warnings = [];

  if (action === 'install') {
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(scriptPath, sourceContent, { encoding: 'utf8', mode: 0o755 });
    try {
      fs.chmodSync(scriptPath, 0o755);
    } catch {}

    let migratedLegacy = false;
    if (fs.existsSync(legacyScriptPath)) {
      fs.unlinkSync(legacyScriptPath);
      migratedLegacy = true;
    }

    const cfg = readJsonSafe(hooksJson, {});
    if (removeLegacyHooksWrapperEntries(cfg)) {
      migratedLegacy = true;
    }

    if (!cfg[AGY_GROUP_NAME] || typeof cfg[AGY_GROUP_NAME] !== 'object' || Array.isArray(cfg[AGY_GROUP_NAME])) {
      cfg[AGY_GROUP_NAME] = {};
    }
    if (!Array.isArray(cfg[AGY_GROUP_NAME].PreInvocation)) {
      cfg[AGY_GROUP_NAME].PreInvocation = [];
    }

    const list = cfg[AGY_GROUP_NAME].PreInvocation;
    const existingIdx = list.findIndex(isAnySessionGuardEntry);
    const entry = { type: 'command', command, timeout: 5 };
    if (existingIdx >= 0) {
      list[existingIdx] = entry;
    } else {
      list.push(entry);
    }

    if (!Array.isArray(cfg[AGY_GROUP_NAME].PreToolUse)) {
      cfg[AGY_GROUP_NAME].PreToolUse = [];
    }
    const toolList = cfg[AGY_GROUP_NAME].PreToolUse;
    const toolEntry = {
      matcher: 'invoke_subagent|swarm|write_file|edit_file|run_command',
      hooks: [{ type: 'command', command, timeout: 5 }],
    };
    const existingToolIdx = toolList.findIndex(
      (g) => g && Array.isArray(g.hooks) && g.hooks.some(isAnySessionGuardEntry)
    );
    if (existingToolIdx >= 0) {
      toolList[existingToolIdx] = toolEntry;
    } else {
      toolList.push(toolEntry);
    }

    writeJsonPretty(hooksJson, cfg);
    ensureUserConfig(userConfigOpts);
    const skills = syncBundledAntigravitySkills(skillsDir);
    warnings.push(...skills.warnings);

    if (!nodeInPath) {
      warnings.push(
        `node not found in non-interactive shell PATH; pinned hook command to ${quoteIfNeeded(process.execPath)}`
      );
    }
    const suffix = migratedLegacy ? ' (migrated legacy session-guard.py)' : '';
    const skillsSuffix = ` and synced ${skills.installed.length}/${skills.bundled.length} bundled skills -> ${skillsDir}`;
    const warnSuffix = warnings.length ? ` [warn: ${warnings.join('; ')}]` : '';
    return {
      harness: 'antigravity',
      ok: true,
      migratedLegacy,
      nodeInPath,
      skills,
      warnings,
      message: `installed session-guard.mjs -> ${scriptPath}, registered "${AGY_GROUP_NAME}" PreInvocation in ${hooksJson}${skillsSuffix}${suffix}${warnSuffix}`,
    };
  }

  if (action === 'check' || action === 'status') {
    const scriptExists = fs.existsSync(scriptPath);
    const scriptMatches = scriptExists && fs.readFileSync(scriptPath, 'utf8') === sourceContent;
    const legacyScriptExists = fs.existsSync(legacyScriptPath);
    let hookRegistered = false;
    let legacyHookPresent = false;
    let registeredCommand = '';

    if (fs.existsSync(hooksJson)) {
      try {
        const cfg = readJsonSafe(hooksJson, {});
        const groupList = cfg?.[AGY_GROUP_NAME]?.PreInvocation;
        if (Array.isArray(groupList)) {
          const match = groupList.find(isCurrentSessionGuardEntry);
          if (match) {
            hookRegistered = true;
            registeredCommand = match.command;
          }
        }
        const legacyList = cfg?.hooks?.PreInvocation;
        if (Array.isArray(legacyList) && legacyList.some(isAnySessionGuardEntry)) {
          legacyHookPresent = true;
        }
      } catch {
        hookRegistered = false;
      }
    }

    const skills = checkBundledAntigravitySkills(skillsDir);
    warnings.push(...skills.warnings);

    if (!nodeInPath && registeredCommand.startsWith('node ')) {
      warnings.push(
        'node is not resolvable in a non-interactive shell PATH; run `contextuate hooks install --harness antigravity` to pin the absolute Node.js binary'
      );
    }

    const hasWindowsTilde =
      process.platform === 'win32' && /(?:^|[\s"'])~[/\\]/.test(registeredCommand);
    if (hasWindowsTilde) {
      warnings.push(
        'Windows hook command uses `~/` which cmd.exe does not expand; run `contextuate hooks install --harness antigravity` to write an absolute Windows script path'
      );
    }

    const ok =
      scriptMatches &&
      hookRegistered &&
      !legacyScriptExists &&
      !legacyHookPresent &&
      !hasWindowsTilde &&
      skills.ok;
    const warnSuffix = warnings.length ? ` [warn: ${warnings.join('; ')}]` : '';
    return {
      harness: 'antigravity',
      ok,
      scriptExists,
      scriptMatches,
      hookRegistered,
      legacyScriptExists,
      legacyHookPresent,
      hasWindowsTilde,
      skillsOk: skills.ok,
      skills,
      nodeInPath,
      warnings,
      message: ok
        ? `antigravity: session-guard.mjs installed and registered in "${AGY_GROUP_NAME}" (${hooksJson}); ${skills.current.length}/${skills.bundled.length} bundled skills current${warnSuffix}`
        : `antigravity: drift detected (scriptExists=${scriptExists}, scriptMatches=${scriptMatches}, hookRegistered=${hookRegistered}, legacyScriptExists=${legacyScriptExists}, legacyHookPresent=${legacyHookPresent}, hasWindowsTilde=${hasWindowsTilde}, skillsMissing=[${skills.missing.join(',')}], skillsDrifted=[${skills.drifted.join(',')}])` + warnSuffix,
    };
  }

  if (action === 'uninstall') {
    let removedScript = false;
    let removedEntry = false;
    if (fs.existsSync(scriptPath)) {
      fs.unlinkSync(scriptPath);
      removedScript = true;
    }
    if (fs.existsSync(legacyScriptPath)) {
      fs.unlinkSync(legacyScriptPath);
      removedScript = true;
    }
    if (fs.existsSync(hooksJson)) {
      const cfg = readJsonSafe(hooksJson, {});
      let changed = false;

      if (Array.isArray(cfg?.[AGY_GROUP_NAME]?.PreToolUse)) {
        const before = cfg[AGY_GROUP_NAME].PreToolUse.length;
        cfg[AGY_GROUP_NAME].PreToolUse = cfg[AGY_GROUP_NAME].PreToolUse.filter(
          (g) => !(g && Array.isArray(g.hooks) && g.hooks.some(isAnySessionGuardEntry))
        );
        if (cfg[AGY_GROUP_NAME].PreToolUse.length < before) {
          removedEntry = true;
          changed = true;
          if (cfg[AGY_GROUP_NAME].PreToolUse.length === 0) {
            delete cfg[AGY_GROUP_NAME].PreToolUse;
          }
        }
      }

      if (Array.isArray(cfg?.[AGY_GROUP_NAME]?.PreInvocation)) {
        const before = cfg[AGY_GROUP_NAME].PreInvocation.length;
        cfg[AGY_GROUP_NAME].PreInvocation = cfg[AGY_GROUP_NAME].PreInvocation.filter(
          (e) => !isAnySessionGuardEntry(e)
        );
        if (cfg[AGY_GROUP_NAME].PreInvocation.length < before) {
          removedEntry = true;
          changed = true;
          if (cfg[AGY_GROUP_NAME].PreInvocation.length === 0) {
            delete cfg[AGY_GROUP_NAME].PreInvocation;
          }
        }
      }

      if (cfg?.[AGY_GROUP_NAME] && typeof cfg[AGY_GROUP_NAME] === 'object') {
        const remainingKeys = Object.keys(cfg[AGY_GROUP_NAME]).filter((k) => k !== 'enabled');
        if (remainingKeys.length === 0) {
          delete cfg[AGY_GROUP_NAME];
        }
      }

      if (removeLegacyHooksWrapperEntries(cfg)) {
        removedEntry = true;
        changed = true;
      }

      if (changed) {
        writeJsonPretty(hooksJson, cfg);
        ensureUserConfig(userConfigOpts);
      }
    }
    const skills = uninstallBundledAntigravitySkills(skillsDir);
    return {
      harness: 'antigravity',
      ok: true,
      removedScript,
      removedEntry,
      skills,
      message: `antigravity: uninstalled session-guard (script=${removedScript}, hookEntry=${removedEntry}, skillsRemoved=${skills.removed.length})`,
    };
  }

  throw new Error(`Unknown action "${action}"`);
}

function handleInformationalHarness(harness, action, homeDir, { explicit = true } = {}) {
  const target =
    harness === 'claude'
      ? path.join(homeDir, '.claude', 'settings.json')
      : path.join(homeDir, '.codex', 'config.toml');
  const exists = fs.existsSync(target);
  if (action === 'install' || action === 'uninstall') {
    return {
      harness,
      ok: !explicit,
      skipped: !explicit,
      notImplemented: true,
      message: `${harness}: ${action} is not yet implemented (no files modified; see harnesses/${harness}/STANDARD.md)`,
    };
  }
  return {
    harness,
    ok: true,
    message: `${harness}: ${action} — config ${exists ? 'present' : 'not found'} (${target}); no managed hooks implemented yet; see harnesses/${harness}/STANDARD.md`,
  };
}

export function runHooks(action = 'status', options = {}) {
  const isDefaultHome = !options.homeDir || path.resolve(options.homeDir) === path.resolve(os.homedir());
  const homeDir = options.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const quiet = Boolean(options.quiet);
  const harnessArg = options.harness || (action === 'status' ? 'detect' : null);
  const checkNodePath = typeof options.checkNodePath === 'function' ? options.checkNodePath : isNodeInNonInteractivePath;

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

  const explicit = Boolean(harnessArg && harnessArg !== 'detect');
  const results = [];
  for (const h of targets) {
    let res;
    if (h === 'antigravity') {
      res = handleAntigravity(action, homeDir, { isDefaultHome, checkNodePath });
    } else {
      res = handleInformationalHarness(h, action, homeDir, { explicit });
    }
    results.push(res);
    if (!quiet) console.log(res.message);
  }

  const ok =
    !explicit && (action === 'install' || action === 'uninstall')
      ? results.some((r) => !r.notImplemented && r.ok) && results.every((r) => r.ok)
      : results.every((r) => r.ok);

  return {
    ok,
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

Install, verify, or uninstall per-harness Contextuate v3 lifecycle hooks and bundled skills.

Options:
  --harness <name>   Target harness: antigravity, claude, codex, or detect
  --home <dir>       Override home directory (useful for testing)
  -h, --help         Show this help`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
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
