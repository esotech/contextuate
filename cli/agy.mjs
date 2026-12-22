#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  parseConversationArgs,
  printConversationHelp,
  runConversation,
} from './agy-conversation.mjs';
import { parseForkArgs, printForkHelp, runFork } from './agy-fork.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = path.join(__dirname, 'contextuate.mjs');
const LOCK_STALE_SECONDS = 900;
const LOG_MAX_BYTES = 524288;
const LOG_KEEP_LINES = 500;
const WAIT_PID_TIMEOUT_SECONDS = 90;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isoNow() {
  return new Date().toISOString();
}

function xmlEscape(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function defaultHostName() {
  const raw = (os.hostname() || 'localhost').split('.')[0].trim().toLowerCase();
  return raw || 'localhost';
}

export function defaultLogPath({ homeDir = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const explicit = (env.AGY_RC_LOG || '').trim();
  if (explicit) return explicit;
  if (platform === 'win32') {
    const base = (env.LOCALAPPDATA || '').trim() || path.join(homeDir, 'AppData', 'Local');
    return path.join(base, 'antigravity', 'cache', 'rc-restart.log');
  }
  const cacheRoot = (env.XDG_CACHE_HOME || '').trim() || path.join(homeDir, '.cache');
  return path.join(cacheRoot, 'antigravity', 'rc-restart.log');
}

function isExecutableFile(filePath, platform = process.platform) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAgyBin({ explicit = '', homeDir = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const override = (explicit || env.AGY_BIN || '').trim();
  if (override) {
    if (isExecutableFile(override, platform)) return path.resolve(override);
    throw new Error(`AGY binary not found or not executable: "${override}"`);
  }

  const candidates = [];
  if (platform === 'win32') {
    if (env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'));
    candidates.push(path.join(homeDir, '.local', 'bin', 'agy.exe'));
  } else {
    candidates.push(path.join(homeDir, '.local', 'bin', 'agy'));
  }

  const pathDirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  const binNames = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
  for (const dir of pathDirs) {
    for (const name of binNames) {
      candidates.push(path.join(dir, name));
    }
  }

  if (platform !== 'win32') {
    candidates.push('/opt/homebrew/bin/agy', '/usr/local/bin/agy');
  }

  for (const candidate of candidates) {
    if (isExecutableFile(candidate, platform)) return path.resolve(candidate);
  }

  throw new Error(
    `Could not find executable "agy" binary (checked --agy-bin, AGY_BIN, ${path.join(homeDir, '.local', 'bin')}, PATH).`
  );
}

export function parseInstanceNameFromStatus(statusText) {
  const match = String(statusText || '').match(/^\s*Instance name:\s*([^\s(]+)/m);
  return match ? match[1].trim() : '';
}

function spawnOptionsForBin(cmd, extra = {}) {
  const isWinBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(cmd || ''));
  return isWinBatch ? { ...extra, shell: true, windowsHide: true } : { ...extra, windowsHide: true };
}

function detectCurrentInstanceName(agyBin, env = process.env) {
  try {
    const out = execFileSync(
      agyBin,
      ['remote-control', 'status'],
      spawnOptionsForBin(agyBin, {
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 5000,
        env,
      }),
    );
    return parseInstanceNameFromStatus(out);
  } catch {
    return '';
  }
}

function ensureSystemdEnv(env = process.env) {
  const out = { ...env };
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') return out;
  const uid = process.getuid();
  if (!out.XDG_RUNTIME_DIR && fs.existsSync(`/run/user/${uid}`)) {
    out.XDG_RUNTIME_DIR = `/run/user/${uid}`;
  }
  if (!out.DBUS_SESSION_BUS_ADDRESS && out.XDG_RUNTIME_DIR && fs.existsSync(`${out.XDG_RUNTIME_DIR}/bus`)) {
    out.DBUS_SESSION_BUS_ADDRESS = `unix:path=${out.XDG_RUNTIME_DIR}/bus`;
  }
  return out;
}

function hasUserSystemd(env = process.env) {
  if (process.platform !== 'linux') return false;
  try {
    execFileSync('systemd-run', ['--version'], { stdio: 'ignore', timeout: 2000, env });
    execFileSync('systemctl', ['--user', 'show-environment'], { stdio: 'ignore', timeout: 2000, env });
    return true;
  } catch {
    return false;
  }
}

function hasMacGuiLaunchd(env = process.env) {
  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') return false;
  try {
    execFileSync('launchctl', ['print', `gui/${process.getuid()}`], { stdio: 'ignore', timeout: 2000, env });
    return true;
  } catch {
    return false;
  }
}

export function detectLauncher({ sync = false, env = process.env, platform = process.platform, forceLauncher = '' } = {}) {
  if (sync) return { id: 'inline', mode: 'foreground (--sync)', launcher: 'inline' };
  if (forceLauncher === 'detached') {
    return { id: 'detached', mode: 'detached (Node.js child_process)', launcher: 'node spawn(detached)' };
  }
  if (platform === 'linux' && hasUserSystemd(env)) {
    return {
      id: 'systemd',
      mode: 'detached (transient systemd user unit)',
      launcher: 'systemd-run --user --collect --no-block',
    };
  }
  if (platform === 'darwin' && hasMacGuiLaunchd(env)) {
    return {
      id: 'launchd',
      mode: 'detached (transient macOS LaunchAgent)',
      launcher: `launchctl bootstrap gui/${process.getuid()}`,
    };
  }
  return {
    id: 'detached',
    mode: 'detached (Node.js child_process)',
    launcher: 'node spawn(detached)',
  };
}

function prepareLogFile(preferredPath) {
  try {
    fs.mkdirSync(path.dirname(preferredPath), { recursive: true });
    fs.appendFileSync(preferredPath, '', 'utf8');
    return preferredPath;
  } catch {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
    const fallback = path.join(os.tmpdir(), `contextuate-agy-restart-${uid}.log`);
    fs.appendFileSync(fallback, '', 'utf8');
    return fallback;
  }
}

export function rotateLogFile(logFile, { maxBytes = LOG_MAX_BYTES, keepLines = LOG_KEEP_LINES } = {}) {
  try {
    const st = fs.statSync(logFile);
    if (!st.isFile() || st.size <= maxBytes) return false;
    const lines = fs.readFileSync(logFile, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/);
    const kept = lines.slice(-keepLines).join('\n');
    const tmp = `${logFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, `${kept}\n`, 'utf8');
    fs.renameSync(tmp, logFile);
    return true;
  } catch {
    return false;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function acquireWorkerLock(logFile, { staleSeconds = LOCK_STALE_SECONDS, pid = process.pid } = {}) {
  const lockDir = path.join(path.dirname(logFile), 'rc-restart.lock.d');
  const ownerPath = path.join(lockDir, 'owner');

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(ownerPath, `${pid}|${Math.floor(Date.now() / 1000)}\n`, 'utf8');
      return { acquired: true, lockDir, ownerPath };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        return { acquired: false, lockDir, reason: err.message };
      }

      let ownerPid = 0;
      let lockEpoch = 0;
      try {
        const raw = fs.readFileSync(ownerPath, 'utf8').trim();
        const [pStr, eStr] = raw.split('|');
        ownerPid = Number.parseInt(pStr, 10) || 0;
        lockEpoch = Number.parseInt(eStr, 10) || 0;
      } catch {}

      const nowEpoch = Math.floor(Date.now() / 1000);
      const isFresh = lockEpoch > 0 && nowEpoch - lockEpoch < staleSeconds;
      const alive = ownerPid > 0 && ownerPid !== pid && isPidAlive(ownerPid);

      if (alive && isFresh) {
        return { acquired: false, lockDir, ownerPid };
      }

      try {
        fs.rmSync(ownerPath, { force: true });
        fs.rmdirSync(lockDir);
      } catch {}
    }
  }

  return { acquired: false, lockDir, reason: 'lock busy' };
}

export function releaseWorkerLock(lock) {
  if (!lock || !lock.acquired) return;
  try {
    fs.rmSync(lock.ownerPath, { force: true });
    fs.rmdirSync(lock.lockDir);
  } catch {}
  lock.acquired = false;
}

function runCommandToLog(cmd, args, logFile, { env = process.env, echo = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(
      cmd,
      args,
      spawnOptionsForBin(cmd, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      }),
    );

    const handleChunk = (chunk) => {
      const text = chunk.toString('utf8');
      try {
        fs.appendFileSync(logFile, text, 'utf8');
      } catch {}
      if (echo) process.stdout.write(text);
    };

    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);

    child.on('error', (err) => {
      const line = `[${isoNow()}] Command error (${cmd}): ${err.message}\n`;
      try {
        fs.appendFileSync(logFile, line, 'utf8');
      } catch {}
      if (echo) process.stdout.write(line);
      resolve(1);
    });

    child.on('close', (code) => {
      resolve(typeof code === 'number' ? code : 1);
    });
  });
}

function getDaemonServePids() {
  if (process.platform === 'win32') return [];
  try {
    const out = execFileSync('ps', ['-eo', 'pid,args'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: 3000,
    });
    const pids = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^\s*(\d+)\s+(.*)$/);
      if (!m) continue;
      const pid = Number.parseInt(m[1], 10);
      if (pid === process.pid) continue;
      if (/(^|\/|\s)agy(\.exe)?\s+remote-control\s+serve(\s|$)/.test(m[2])) {
        pids.push(pid);
      }
    }
    return pids;
  } catch {
    return [];
  }
}

export function readLogTail(logFile, lineCount = 30) {
  if (!fs.existsSync(logFile)) {
    return { exists: false, empty: false, totalLines: 0, lines: [], header: `Log file not found: ${logFile}` };
  }
  const content = fs.readFileSync(logFile, 'utf8');
  if (!content.trim()) {
    return { exists: true, empty: true, totalLines: 0, lines: [], header: `Log file is empty: ${logFile}` };
  }
  const allLines = content.replace(/\r?\n$/, '').split(/\r?\n/);
  const count = Math.max(1, lineCount);
  const tail = allLines.slice(-count);
  return {
    exists: true,
    empty: false,
    totalLines: allLines.length,
    lines: tail,
    header: `=== ${logFile} (last ${tail.length} of ${allLines.length} lines) ===`,
  };
}

function buildLaunchdPlist({ label, programArgs, env, homeDir }) {
  const argsXml = programArgs.map((a) => `    <string>${xmlEscape(a)}</string>`).join('\n');
  const envPairs = [
    ['PATH', env.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'],
    ['HOME', homeDir],
  ];
  if (env.AGY_BIN) envPairs.push(['AGY_BIN', env.AGY_BIN]);
  if (env.AGY_RC_LOG) envPairs.push(['AGY_RC_LOG', env.AGY_RC_LOG]);
  if (env.AGY_RC_NAME) envPairs.push(['AGY_RC_NAME', env.AGY_RC_NAME]);
  if (env.XDG_CACHE_HOME) envPairs.push(['XDG_CACHE_HOME', env.XDG_CACHE_HOME]);

  const envXml = envPairs
    .map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`)
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>/dev/null</string>
</dict>
</plist>
`;
}

function cleanupMacLaunchdJob(label, plistPath) {
  if (plistPath) {
    try {
      fs.rmSync(plistPath, { force: true });
    } catch {}
  }
  if (label && process.platform === 'darwin' && typeof process.getuid === 'function') {
    try {
      const child = spawn('launchctl', ['bootout', `gui/${process.getuid()}/${label}`], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
    } catch {}
  }
}

export async function runAgyWorker(opts) {
  const env = ensureSystemdEnv(opts.env || process.env);
  const logFile = prepareLogFile(opts.logFile);
  rotateLogFile(logFile);

  const echo = Boolean(opts.sync && !opts.quiet);
  const logLine = (msg) => {
    const line = `[${isoNow()}] ${msg}\n`;
    try {
      fs.appendFileSync(logFile, line, 'utf8');
    } catch {}
    if (echo) process.stdout.write(line);
  };

  const lock = acquireWorkerLock(logFile);
  if (!lock.acquired) {
    const why = lock.ownerPid
      ? `another contextuate agy worker (PID ${lock.ownerPid}) holds active lock "${lock.lockDir}"`
      : `unable to acquire lock "${lock.lockDir}" (${lock.reason || 'busy'})`;
    logLine(`Skipping restart: ${why}.`);
    cleanupMacLaunchdJob(opts.launchdLabel, opts.launchdPlist);
    return { ok: true, skipped: true, logFile };
  }

  const onSignal = () => {
    releaseWorkerLock(lock);
    process.exit(143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const retryDelayMs = typeof opts.retryDelayMs === 'number' ? opts.retryDelayMs : 3000;
  const stopPauseMs = typeof opts.stopPauseMs === 'number' ? opts.stopPauseMs : 1000;
  const statusPauseMs = typeof opts.statusPauseMs === 'number' ? opts.statusPauseMs : 3000;

  let startRc = 0;
  try {
    const startArgs = ['remote-control', 'start', '--name', opts.name];
    if (opts.session) startArgs.push('--session');

    logLine(
      `Starting Antigravity Remote Control ${opts.doUpdate ? 'update + restart' : 'restart'} ` +
        `(name="${opts.name}", session=${Boolean(opts.session)}, update=${Boolean(opts.doUpdate)}, ` +
        `delay=${opts.delay}s, wait_pid=${opts.waitPid || 0}, agy="${opts.agyBin}")`
    );

    if (opts.delay > 0) {
      await sleep(opts.delay * 1000);
    }

    if (opts.waitPid > 0) {
      if (isPidAlive(opts.waitPid)) {
        logLine(`Waiting up to ${WAIT_PID_TIMEOUT_SECONDS}s for PID ${opts.waitPid} to exit...`);
        let elapsed = 0;
        while (elapsed < WAIT_PID_TIMEOUT_SECONDS && isPidAlive(opts.waitPid)) {
          await sleep(2000);
          elapsed += 2;
        }
        if (isPidAlive(opts.waitPid)) {
          logLine(`Timed out after ${WAIT_PID_TIMEOUT_SECONDS}s waiting for PID ${opts.waitPid}; proceeding.`);
        } else {
          logLine(`PID ${opts.waitPid} exited cleanly.`);
        }
      } else {
        logLine(`PID ${opts.waitPid} is already closed.`);
      }
    }

    logLine('Stopping daemon...');
    const stopRc = await runCommandToLog(opts.agyBin, ['remote-control', 'stop'], logFile, { env, echo });
    if (stopRc !== 0) {
      logLine(`Note: "agy remote-control stop" returned exit ${stopRc} (continuing).`);
    }

    if (opts.doUpdate) {
      logLine(`Updating agy: ${opts.agyBin} update`);
      const updateRc = await runCommandToLog(opts.agyBin, ['update'], logFile, { env, echo });
      if (updateRc !== 0) {
        logLine(`Warning: "agy update" failed with exit ${updateRc} (continuing to start daemon).`);
      }
    }

    if (stopPauseMs > 0) await sleep(stopPauseMs);

    logLine(`Starting daemon: ${opts.agyBin} ${startArgs.join(' ')}`);
    startRc = await runCommandToLog(opts.agyBin, startArgs, logFile, { env, echo });
    if (startRc !== 0) {
      logLine(`Warning: "agy remote-control start" failed (exit ${startRc}); retrying once after ${retryDelayMs}ms...`);
      if (retryDelayMs > 0) await sleep(retryDelayMs);
      startRc = await runCommandToLog(opts.agyBin, startArgs, logFile, { env, echo });
      if (startRc !== 0) {
        logLine(`Error: "agy remote-control start" retry failed (exit ${startRc}).`);
      }
    }

    if (statusPauseMs > 0) await sleep(statusPauseMs);

    logLine('Checking daemon status...');
    await runCommandToLog(opts.agyBin, ['remote-control', 'status'], logFile, { env, echo });
    logLine('Restart sequence finished.');
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    releaseWorkerLock(lock);
    cleanupMacLaunchdJob(opts.launchdLabel, opts.launchdPlist);
  }

  return { ok: startRc === 0, exitCode: startRc, logFile };
}

function buildWorkerArgs(opts, { logFile, agyBin, launchdLabel = '', launchdPlist = '' }) {
  const args = [
    'agy',
    opts.doUpdate ? 'update' : 'restart',
    '--_worker',
    '--no-update-check',
    '--name',
    opts.name,
    '--delay',
    String(opts.delay),
    '--agy-bin',
    agyBin,
    '--log-file',
    logFile,
  ];
  if (opts.waitPid > 0) args.push('--wait-pid', String(opts.waitPid));
  if (opts.session) args.push('--session');
  if (launchdLabel) args.push('--_launchd-label', launchdLabel);
  if (launchdPlist) args.push('--_launchd-plist', launchdPlist);
  return args;
}

function launchDetachedWorker(opts, { agyBin, logFile, launcherInfo, env, homeDir, cliEntry }) {
  const preparedLog = prepareLogFile(logFile);

  if (launcherInfo.id === 'systemd') {
    const unit = `contextuate-agy-${Math.floor(Date.now() / 1000)}-${process.pid}`;
    const workerArgs = buildWorkerArgs(opts, { logFile: preparedLog, agyBin });
    execFileSync(
      'systemd-run',
      [
        '--user',
        `--unit=${unit}`,
        '--description=Restart Antigravity Remote Control daemon',
        '--collect',
        '--no-block',
        `--setenv=AGY_BIN=${agyBin}`,
        `--setenv=AGY_RC_LOG=${preparedLog}`,
        `--setenv=PATH=${env.PATH || ''}`,
        '--',
        process.execPath,
        cliEntry,
        ...workerArgs,
      ],
      { stdio: 'ignore', env }
    );
    return {
      launcher: launcherInfo.id,
      unit,
      logFile: preparedLog,
      message:
        `Queued Antigravity Remote Control ${opts.doUpdate ? 'update + restart' : 'restart'} in transient systemd unit: ${unit}\n` +
        `  Instance name: ${opts.name}\n` +
        `  Delay:         ${opts.delay}s\n` +
        `  Log file:      ${preparedLog}\n` +
        `  Unit logs:     journalctl --user -u "${unit}"\n` +
        `  Daemon status: contextuate agy status`,
    };
  }

  if (launcherInfo.id === 'launchd') {
    const label = `com.contextuate.agy-restart.${Math.floor(Date.now() / 1000)}.${process.pid}`;
    const plistPath = path.join(path.dirname(preparedLog), `${label}.plist`);
    const workerArgs = buildWorkerArgs(opts, {
      logFile: preparedLog,
      agyBin,
      launchdLabel: label,
      launchdPlist: plistPath,
    });
    const plistXml = buildLaunchdPlist({
      label,
      programArgs: [process.execPath, cliEntry, ...workerArgs],
      env,
      homeDir,
    });
    fs.writeFileSync(plistPath, plistXml, 'utf8');
    try {
      execFileSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, plistPath], {
        stdio: 'ignore',
        env,
      });
      return {
        launcher: launcherInfo.id,
        label,
        plistPath,
        logFile: preparedLog,
        message:
          `Queued Antigravity Remote Control ${opts.doUpdate ? 'update + restart' : 'restart'} in transient macOS LaunchAgent: ${label}\n` +
          `  Instance name: ${opts.name}\n` +
          `  Delay:         ${opts.delay}s\n` +
          `  Log file:      ${preparedLog}\n` +
          `  Daemon status: contextuate agy status`,
      };
    } catch {
      try {
        fs.rmSync(plistPath, { force: true });
      } catch {}
    }
  }

  const workerArgs = buildWorkerArgs(opts, { logFile: preparedLog, agyBin });
  const child = spawn(process.execPath, [cliEntry, ...workerArgs], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env,
  });
  child.unref();

  return {
    launcher: 'detached',
    pid: child.pid,
    logFile: preparedLog,
    message:
      `Started Antigravity Remote Control ${opts.doUpdate ? 'update + restart' : 'restart'} in background (PID: ${child.pid})\n` +
      `  Instance name: ${opts.name}\n` +
      `  Delay:         ${opts.delay}s\n` +
      `  Log file:      ${preparedLog}\n` +
      `  Daemon status: contextuate agy status`,
  };
}

function runStatus({ agyBin, logFile, env, quiet = false }) {
  let agyVer = 'unknown';
  try {
    const out = execFileSync(
      agyBin,
      ['--version'],
      spawnOptionsForBin(agyBin, {
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 3000,
        env,
      }),
    );
    agyVer = out.replace(/[\r\n]+/g, ' ').trim() || 'unknown';
  } catch {}

  let rcStatus = '';
  try {
    rcStatus = execFileSync(
      agyBin,
      ['remote-control', 'status'],
      spawnOptionsForBin(agyBin, {
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 5000,
        env,
      }),
    ).trim();
  } catch (err) {
    rcStatus = String(err?.stdout || err?.stderr || err?.message || 'unavailable').trim();
  }

  const servePids = getDaemonServePids();
  const lockPath = path.join(path.dirname(logFile), 'rc-restart.lock.d');
  const lockPresent = fs.existsSync(lockPath);
  const tail = readLogTail(logFile, 8);

  const lines = [
    '=== Antigravity Remote Control Status ===',
    `agy binary:        ${agyBin} (${agyVer})`,
    ...rcStatus.split(/\r?\n/).map((l) => `  ${l}`),
    `Daemon process:    ${servePids.length ? `PID(s) ${servePids.join(', ')}` : 'not running'}`,
    `Restart lock:      ${lockPath} (present=${lockPresent})`,
    '',
    tail.header,
    ...tail.lines,
  ];
  const output = lines.join('\n');
  if (!quiet) console.log(output);
  return { ok: true, agyBin, agyVer, rcStatus, servePids, lockPath, lockPresent, output };
}

export const AGY_SUBCOMMANDS = new Map();

export function registerAgySubcommand({ name, summary, parseArgs, run, printHelp }) {
  if (!name || typeof run !== 'function') {
    throw new Error('registerAgySubcommand requires "name" and "run".');
  }
  AGY_SUBCOMMANDS.set(name, {
    name,
    summary: summary || '',
    parseArgs: typeof parseArgs === 'function' ? parseArgs : (argv) => ({ argv }),
    run,
    printHelp: typeof printHelp === 'function' ? printHelp : null,
  });
}

async function runDaemonAction(action, options = {}) {
  const env = ensureSystemdEnv(options.env || process.env);
  const homeDir = options.homeDir || os.homedir();
  const platform = options.platform || process.platform;
  const cliEntry = options.cliEntry || CLI_ENTRY;
  const logFile = options.logFile || defaultLogPath({ homeDir, env, platform });
  const agyBin = resolveAgyBin({ explicit: options.agyBin, homeDir, env, platform });

  const doUpdate = action === 'update' && !options.noUpdate;
  const delay = typeof options.delay === 'number' ? options.delay : options.sync ? 0 : 2;
  const name =
    (options.name || '').trim() ||
    (env.AGY_RC_NAME || '').trim() ||
    detectCurrentInstanceName(agyBin, env) ||
    defaultHostName();

  const resolvedOpts = {
    ...options,
    doUpdate,
    delay,
    name,
    agyBin,
    logFile,
    env,
  };

  if (options.dryRun) {
    const launcherInfo = detectLauncher({
      sync: Boolean(options.sync),
      env,
      platform,
      forceLauncher: options.forceLauncher,
    });
    const startCmd = `"${agyBin}" remote-control start --name "${name}"${options.session ? ' --session' : ''}`;
    const cmdLines = [];
    if (options.waitPid > 0) cmdLines.push(`    Wait up to ${WAIT_PID_TIMEOUT_SECONDS}s for PID ${options.waitPid} exit`);
    cmdLines.push(`    "${agyBin}" remote-control stop || true`);
    if (doUpdate) cmdLines.push(`    "${agyBin}" update`);
    cmdLines.push('    sleep 1');
    cmdLines.push(`    ${startCmd} (retry once on failure)`);
    cmdLines.push('    sleep 3');
    cmdLines.push(`    "${agyBin}" remote-control status || true`);

    const output =
      `Dry run — no changes made:\n` +
      `  Action:      ${action}\n` +
      `  Mode:        ${launcherInfo.mode}\n` +
      `  Launcher:    ${launcherInfo.launcher}\n` +
      `  Binary:      ${agyBin}\n` +
      `  Name:        ${name}\n` +
      `  Session:     ${Boolean(options.session)}\n` +
      `  Update:      ${doUpdate}\n` +
      `  Delay:       ${delay}s\n` +
      `  Wait PID:    ${options.waitPid || 0}\n` +
      `  Log file:    ${logFile}\n` +
      `  Commands:\n${cmdLines.join('\n')}`;
    if (!options.quiet) console.log(output);
    return { ok: true, dryRun: true, launcher: launcherInfo.id, name, doUpdate, delay, agyBin, logFile, output };
  }

  if (options.worker || options.sync) {
    return runAgyWorker(resolvedOpts);
  }

  const launcherInfo = detectLauncher({
    sync: false,
    env,
    platform,
    forceLauncher: options.forceLauncher,
  });
  const launched = launchDetachedWorker(resolvedOpts, {
    agyBin,
    logFile,
    launcherInfo,
    env,
    homeDir,
    cliEntry,
  });
  if (!options.quiet) console.log(launched.message);
  return { ok: true, detached: true, ...launched, name, doUpdate, delay, agyBin };
}

export async function runAgy(action, options = {}) {
  const entry = AGY_SUBCOMMANDS.get(action);
  if (!entry) {
    const names = [...AGY_SUBCOMMANDS.keys()].join(', ');
    throw new Error(`Unknown agy subcommand "${action}". Expected: ${names}.`);
  }
  return entry.run(options);
}

function parseNonNegInt(raw, flagName) {
  if (!/^\d+$/.test(String(raw ?? ''))) {
    throw new Error(`${flagName} requires a non-negative integer.`);
  }
  return Number.parseInt(raw, 10);
}

function parsePosInt(raw, flagName) {
  if (!/^[1-9]\d*$/.test(String(raw ?? ''))) {
    throw new Error(`${flagName} requires a positive integer.`);
  }
  return Number.parseInt(raw, 10);
}

function parseDaemonArgs(argv, action) {
  const opts = {
    action,
    name: '',
    session: false,
    noUpdate: false,
    delay: undefined,
    waitPid: 0,
    sync: false,
    dryRun: false,
    agyBin: '',
    logFile: '',
    quiet: false,
    worker: false,
    launchdLabel: '',
    launchdPlist: '',
    help: false,
  };

  const valueFlags = {
    '--name': (v) => {
      if (!v) throw new Error('--name requires a non-empty value.');
      opts.name = v;
    },
    '--delay': (v) => {
      opts.delay = parseNonNegInt(v, '--delay');
    },
    '--wait-pid': (v) => {
      opts.waitPid = parseNonNegInt(v, '--wait-pid');
    },
    '--agy-bin': (v) => {
      if (!v) throw new Error('--agy-bin requires a path.');
      opts.agyBin = v;
    },
    '--log-file': (v) => {
      if (!v) throw new Error('--log-file requires a path.');
      opts.logFile = v;
    },
    '--_launchd-label': (v) => {
      opts.launchdLabel = v;
    },
    '--_launchd-plist': (v) => {
      opts.launchdPlist = v;
    },
  };

  const boolFlags = {
    '--session': () => {
      opts.session = true;
    },
    '--no-update': () => {
      opts.noUpdate = true;
    },
    '--sync': () => {
      opts.sync = true;
    },
    '--foreground': () => {
      opts.sync = true;
    },
    '--dry-run': () => {
      opts.dryRun = true;
    },
    '--quiet': () => {
      opts.quiet = true;
    },
    '-q': () => {
      opts.quiet = true;
    },
    '--_worker': () => {
      opts.worker = true;
    },
    '-h': () => {
      opts.help = true;
    },
    '--help': () => {
      opts.help = true;
    },
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (boolFlags[arg]) {
      boolFlags[arg]();
      continue;
    }

    const eqIdx = arg.indexOf('=');
    if (eqIdx > 0) {
      const key = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (valueFlags[key]) {
        valueFlags[key](val);
        continue;
      }
    }

    if (valueFlags[arg]) {
      if (i + 1 >= argv.length) throw new Error(`${arg} requires a value.`);
      valueFlags[arg](argv[++i]);
      continue;
    }

    if (arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}". Run "contextuate agy ${action} --help" for usage.`);
    }

    throw new Error(`Unexpected argument "${arg}". Run "contextuate agy ${action} --help" for usage.`);
  }

  return opts;
}

function parseStatusArgs(argv) {
  const opts = { action: 'status', agyBin: '', logFile: '', quiet: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '-q' || arg === '--quiet') {
      opts.quiet = true;
    } else if (arg === '--agy-bin') {
      if (i + 1 >= argv.length || !argv[i + 1]) throw new Error('--agy-bin requires a path.');
      opts.agyBin = argv[++i];
    } else if (arg.startsWith('--agy-bin=')) {
      opts.agyBin = arg.slice('--agy-bin='.length);
    } else if (arg === '--log-file') {
      if (i + 1 >= argv.length || !argv[i + 1]) throw new Error('--log-file requires a path.');
      opts.logFile = argv[++i];
    } else if (arg.startsWith('--log-file=')) {
      opts.logFile = arg.slice('--log-file='.length);
    } else {
      throw new Error(`Unknown option "${arg}". Run "contextuate agy status --help" for usage.`);
    }
  }
  return opts;
}

function parseLogsArgs(argv) {
  const opts = { action: 'logs', lines: 30, logFile: '', quiet: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '-q' || arg === '--quiet') {
      opts.quiet = true;
    } else if (arg === '--lines' || arg === '--tail') {
      if (i + 1 >= argv.length) throw new Error(`${arg} requires a positive integer.`);
      opts.lines = parsePosInt(argv[++i], arg);
    } else if (arg.startsWith('--lines=')) {
      opts.lines = parsePosInt(arg.slice('--lines='.length), '--lines');
    } else if (arg.startsWith('--tail=')) {
      opts.lines = parsePosInt(arg.slice('--tail='.length), '--tail');
    } else if (arg === '--log-file') {
      if (i + 1 >= argv.length || !argv[i + 1]) throw new Error('--log-file requires a path.');
      opts.logFile = argv[++i];
    } else if (arg.startsWith('--log-file=')) {
      opts.logFile = arg.slice('--log-file='.length);
    } else if (/^\d+$/.test(arg)) {
      opts.lines = parsePosInt(arg, 'logs line count');
    } else {
      throw new Error(`Unknown option "${arg}". Run "contextuate agy logs --help" for usage.`);
    }
  }
  return opts;
}

function printDaemonHelp(action) {
  const desc =
    action === 'update'
      ? 'Detached daemon stop + "agy update" + start.'
      : 'Detached daemon stop + start (reloads sidebar/project config, no update).';
  console.log(`Usage: contextuate agy ${action} [options]

${desc}

Options:
  --name <name>   Instance name for "agy remote-control start --name"
                  (default: $AGY_RC_NAME, current daemon name, or lowercase hostname)
  --session       Pass --session to "agy remote-control start" (login-scoped)
  --delay <secs>  Seconds to wait before stopping (default: 2 detached, 0 with --sync)
  --wait-pid <id> Wait up to 90s for an interactive agy PID to exit before stopping
  --sync          Run inline in the foreground instead of detaching (local shell only)
  --dry-run       Print resolved launcher, binary, and commands without executing
  --agy-bin <p>   Explicit path to the "agy" executable (or $AGY_BIN)
  --log-file <p>  Custom restart log path (or $AGY_RC_LOG)
  -h, --help      Show this help`);
}

registerAgySubcommand({
  name: 'restart',
  summary: 'Detached daemon stop + start (reloads sidebar/project config, no update)',
  parseArgs: (argv) => parseDaemonArgs(argv, 'restart'),
  run: (opts) => runDaemonAction('restart', opts),
  printHelp: () => printDaemonHelp('restart'),
});

registerAgySubcommand({
  name: 'update',
  summary: 'Detached daemon stop + "agy update" + start',
  parseArgs: (argv) => parseDaemonArgs(argv, 'update'),
  run: (opts) => runDaemonAction('update', opts),
  printHelp: () => printDaemonHelp('update'),
});

registerAgySubcommand({
  name: 'status',
  summary: 'Read-only check: agy version, daemon status, serve PIDs, lock, log tail',
  parseArgs: parseStatusArgs,
  run: (opts = {}) => {
    const env = ensureSystemdEnv(opts.env || process.env);
    const homeDir = opts.homeDir || os.homedir();
    const platform = opts.platform || process.platform;
    const logFile = opts.logFile || defaultLogPath({ homeDir, env, platform });
    const agyBin = resolveAgyBin({ explicit: opts.agyBin, homeDir, env, platform });
    return runStatus({ agyBin, logFile, env, quiet: opts.quiet });
  },
  printHelp: () =>
    console.log(`Usage: contextuate agy status [options]

Read-only check: agy version, daemon status, serve PIDs, lock, and recent log tail.

Options:
  --agy-bin <p>   Explicit path to the "agy" executable (or $AGY_BIN)
  --log-file <p>  Custom restart log path (or $AGY_RC_LOG)
  -h, --help      Show this help`),
});

registerAgySubcommand({
  name: 'logs',
  summary: 'Print the last N lines of the restart log (default: 30)',
  parseArgs: parseLogsArgs,
  run: (opts = {}) => {
    const env = ensureSystemdEnv(opts.env || process.env);
    const homeDir = opts.homeDir || os.homedir();
    const platform = opts.platform || process.platform;
    const logFile = opts.logFile || defaultLogPath({ homeDir, env, platform });
    const tail = readLogTail(logFile, opts.lines || 30);
    const output = [tail.header, ...tail.lines].join('\n');
    if (!opts.quiet) console.log(output);
    return { ok: true, logFile, ...tail, output };
  },
  printHelp: () =>
    console.log(`Usage: contextuate agy logs [N] [options]

Print the last N lines of the restart log (default: 30).

Options:
  --lines <N>     Number of lines to display (also positional [N] or --tail <N>)
  --log-file <p>  Custom restart log path (or $AGY_RC_LOG)
  -h, --help      Show this help`),
});

registerAgySubcommand({
  name: 'conversation',
  summary: 'Manage Antigravity conversations via ConversationService (find, list, get, create, update, archive, delete, copy)',
  parseArgs: parseConversationArgs,
  run: runConversation,
  printHelp: (opts) => printConversationHelp(opts?.subaction || null),
});
registerAgySubcommand({
  name: 'fork',
  summary: 'Forkestrator: deterministic multi-phase conversation chaining (init, next, status, list, search, close, prune)',
  parseArgs: parseForkArgs,
  run: runFork,
  printHelp: () => printForkHelp(),
});

export function parseAgyArgs(argv) {
  if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
    return { action: null, help: true };
  }

  const action = argv[0];
  const rest = argv.slice(1);
  const entry = AGY_SUBCOMMANDS.get(action);

  if (!entry) {
    if (action.startsWith('-')) {
      throw new Error(`Unknown option "${action}". Run "contextuate agy --help" for usage.`);
    }
    return { action, argv: rest, help: false };
  }

  if (rest.includes('-h') || rest.includes('--help')) {
    return { action, help: true };
  }

  const parsed = entry.parseArgs(rest);
  return { ...parsed, action };
}

export function printAgyHelp(action = null) {
  if (action && AGY_SUBCOMMANDS.has(action)) {
    const entry = AGY_SUBCOMMANDS.get(action);
    if (entry.printHelp) {
      entry.printHelp();
      return;
    }
  }

  const rows = [...AGY_SUBCOMMANDS.values()]
    .map((cmd) => `  ${cmd.name.padEnd(15)} ${cmd.summary}`)
    .join('\n');

  console.log(`Usage: contextuate agy <subcommand> [options]

Antigravity CLI utilities (detached Remote Control daemon management & extensions).

Subcommands:
${rows}

Run "contextuate agy <subcommand> --help" for subcommand-specific options.`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const parsed = parseAgyArgs(process.argv.slice(2));
    if (parsed.help) {
      printAgyHelp(parsed.action);
      process.exit(0);
    }
    const res = await runAgy(parsed.action, parsed);
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    console.error(`contextuate agy error: ${err.message}`);
    process.exit(1);
  }
}
