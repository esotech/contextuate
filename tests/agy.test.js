import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  AGY_SUBCOMMANDS,
  acquireWorkerLock,
  parseAgyArgs,
  parseInstanceNameFromStatus,
  registerAgySubcommand,
  releaseWorkerLock,
  rotateLogFile,
  runAgy,
} from '../cli/agy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = path.resolve(__dirname, '../cli/contextuate.mjs');

function makeTempDir(prefix = 'contextuate-agy-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockAgy(dir, { instanceName = 'devbox', failFirstStart = false } = {}) {
  const traceFile = path.join(dir, 'agy-trace.log');
  const startCounterFile = path.join(dir, 'start-count.txt');
  const jsPath = path.join(dir, process.platform === 'win32' ? 'mock-agy.mjs' : 'mock-agy');
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(traceFile)}, args.join(' ') + '\\n', 'utf8');

if (args[0] === '--version') {
  console.log('agy 2.99.0-test');
  process.exit(0);
}
if (args[0] === 'remote-control' && args[1] === 'status') {
  console.log('Daemon state = running');
  console.log('Instance name: ${instanceName} (find it at https://antigravity.google.com)');
  process.exit(0);
}
if (args[0] === 'remote-control' && args[1] === 'stop') {
  console.log('Stopped daemon');
  process.exit(0);
}
if (args[0] === 'update') {
  console.log('Updated agy to 2.99.1-test');
  process.exit(0);
}
if (args[0] === 'remote-control' && args[1] === 'start') {
  const prev = fs.existsSync(${JSON.stringify(startCounterFile)})
    ? Number.parseInt(fs.readFileSync(${JSON.stringify(startCounterFile)}, 'utf8'), 10)
    : 0;
  fs.writeFileSync(${JSON.stringify(startCounterFile)}, String(prev + 1), 'utf8');
  if (${JSON.stringify(failFirstStart)} && prev === 0) {
    console.error('transient start failure');
    process.exit(1);
  }
  console.log('Started daemon');
  process.exit(0);
}
process.exit(0);
`;
  fs.writeFileSync(jsPath, script, { mode: 0o755 });
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, 'mock-agy.cmd');
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
    return { scriptPath: cmdPath, traceFile };
  }
  return { scriptPath: jsPath, traceFile };
}

test('parseAgyArgs handles subcommands, flags, and validation errors', () => {
  const r = parseAgyArgs(['restart', '--name', 'box1', '--delay=5', '--session', '--dry-run']);
  assert.equal(r.action, 'restart');
  assert.equal(r.name, 'box1');
  assert.equal(r.delay, 5);
  assert.equal(r.session, true);
  assert.equal(r.dryRun, true);

  const l = parseAgyArgs(['logs', '50']);
  assert.equal(l.action, 'logs');
  assert.equal(l.lines, 50);

  const h = parseAgyArgs([]);
  assert.equal(h.help, true);

  assert.throws(() => parseAgyArgs(['restart', '--delay', '-1']), /non-negative integer/);
  assert.throws(() => parseAgyArgs(['restart', '--bogus']), /Unknown option/);
});

test('parseInstanceNameFromStatus extracts instance name cleanly', () => {
  const sample = 'Daemon state = running\nInstance name: workstation-1 (find it at https://antigravity.google.com)\n';
  assert.equal(parseInstanceNameFromStatus(sample), 'workstation-1');
  assert.equal(parseInstanceNameFromStatus('Daemon state = stopped'), '');
});

test('agy restart and update --dry-run resolve instance name and command plan', async () => {
  const tmp = makeTempDir();
  try {
    const { scriptPath } = createMockAgy(tmp, { instanceName: 'auto-host' });
    const logFile = path.join(tmp, 'rc-restart.log');

    const r = await runAgy('restart', {
      agyBin: scriptPath,
      logFile,
      dryRun: true,
      quiet: true,
      env: { ...process.env, AGY_RC_NAME: '' },
    });
    assert.equal(r.ok, true);
    assert.equal(r.dryRun, true);
    assert.equal(r.name, 'auto-host');
    assert.equal(r.doUpdate, false);
    assert.doesNotMatch(r.output, /" update/);

    const u = await runAgy('update', {
      agyBin: scriptPath,
      logFile,
      dryRun: true,
      quiet: true,
      name: 'custom-host',
      session: true,
      delay: 4,
    });
    assert.equal(u.ok, true);
    assert.equal(u.name, 'custom-host');
    assert.equal(u.doUpdate, true);
    assert.equal(u.delay, 4);
    assert.match(u.output, /" update/);
    assert.match(u.output, /remote-control start --name "custom-host" --session/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agy restart and update --sync run expected sequence and retry failed start once', async () => {
  const tmp = makeTempDir();
  try {
    const { scriptPath, traceFile } = createMockAgy(tmp, { failFirstStart: true });
    const logFile = path.join(tmp, 'rc-restart.log');

    const restartRes = await runAgy('restart', {
      agyBin: scriptPath,
      logFile,
      name: 'box-a',
      sync: true,
      delay: 0,
      stopPauseMs: 0,
      retryDelayMs: 10,
      statusPauseMs: 0,
      quiet: true,
    });
    assert.equal(restartRes.ok, true);

    const restartTrace = fs.readFileSync(traceFile, 'utf8').trim().split('\n');
    assert.deepEqual(restartTrace, [
      'remote-control stop',
      'remote-control start --name box-a',
      'remote-control start --name box-a',
      'remote-control status',
    ]);

    // Now test update --sync
    fs.writeFileSync(traceFile, '', 'utf8');
    const updateRes = await runAgy('update', {
      agyBin: scriptPath,
      logFile,
      name: 'box-b',
      session: true,
      sync: true,
      delay: 0,
      stopPauseMs: 0,
      retryDelayMs: 10,
      statusPauseMs: 0,
      quiet: true,
    });
    assert.equal(updateRes.ok, true);

    const updateTrace = fs.readFileSync(traceFile, 'utf8').trim().split('\n');
    assert.deepEqual(updateTrace, [
      'remote-control stop',
      'update',
      'remote-control start --name box-b --session',
      'remote-control status',
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('acquireWorkerLock blocks active live lock and reclaims stale dead lock', () => {
  const tmp = makeTempDir();
  try {
    const logFile = path.join(tmp, 'rc-restart.log');
    const lock1 = acquireWorkerLock(logFile, { pid: process.pid });
    assert.equal(lock1.acquired, true);

    // Different caller sees live PID holding fresh lock
    const lock2 = acquireWorkerLock(logFile, { pid: process.pid + 12345 });
    assert.equal(lock2.acquired, false);
    assert.equal(lock2.ownerPid, process.pid);

    // Simulate dead PID + stale timestamp
    fs.writeFileSync(lock1.ownerPath, '999999|1000\n', 'utf8');
    const lock3 = acquireWorkerLock(logFile, { pid: process.pid });
    assert.equal(lock3.acquired, true);

    releaseWorkerLock(lock3);
    assert.equal(fs.existsSync(lock3.lockDir), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rotateLogFile trims oversized logs to keepLines', () => {
  const tmp = makeTempDir();
  try {
    const logFile = path.join(tmp, 'rc-restart.log');
    const lines = Array.from({ length: 100 }, (_, i) => `line-${i + 1}-${'x'.repeat(20)}`);
    fs.writeFileSync(logFile, lines.join('\n') + '\n', 'utf8');

    const rotated = rotateLogFile(logFile, { maxBytes: 500, keepLines: 10 });
    assert.equal(rotated, true);
    const kept = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    assert.equal(kept.length, 10);
    assert.match(kept[kept.length - 1], /^line-100-/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('detached worker completes full update+restart lifecycle after parent returns', async () => {
  const tmp = makeTempDir();
  try {
    const { scriptPath, traceFile } = createMockAgy(tmp);
    const logFile = path.join(tmp, 'rc-restart.log');

    const res = await runAgy('update', {
      agyBin: scriptPath,
      logFile,
      name: 'detached-box',
      delay: 0,
      forceLauncher: 'detached',
      cliEntry: CLI_ENTRY,
      quiet: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.detached, true);
    assert.equal(res.launcher, 'detached');
    assert.ok(res.pid > 0);

    // Wait up to 10s for detached worker to finish writing "Restart sequence finished."
    const deadline = Date.now() + 10000;
    let logContent = '';
    while (Date.now() < deadline) {
      if (fs.existsSync(logFile)) {
        logContent = fs.readFileSync(logFile, 'utf8');
        if (logContent.includes('Restart sequence finished.')) break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    assert.match(logContent, /Restart sequence finished\./);
    const trace = fs.readFileSync(traceFile, 'utf8').trim().split('\n');
    assert.deepEqual(trace, [
      'remote-control stop',
      'update',
      'remote-control start --name detached-box',
      'remote-control status',
    ]);

    // Verify status and logs subcommands
    const statusRes = await runAgy('status', { agyBin: scriptPath, logFile, quiet: true });
    assert.equal(statusRes.ok, true);
    assert.match(statusRes.output, /agy 2\.99\.0-test/);
    assert.match(statusRes.output, /Restart sequence finished\./);

    const logsRes = await runAgy('logs', { logFile, lines: 5, quiet: true });
    assert.equal(logsRes.ok, true);
    assert.ok(logsRes.lines.length <= 5);
    assert.match(logsRes.output, /Restart sequence finished\./);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI entrypoint routes contextuate agy --help and subcommand --help cleanly', () => {
  const mainHelp = execFileSync(process.execPath, [CLI_ENTRY, 'agy', '--help', '--no-update-check'], {
    encoding: 'utf8',
  });
  assert.match(mainHelp, /contextuate agy <subcommand>/);
  assert.match(mainHelp, /restart/);
  assert.match(mainHelp, /update/);

  const restartHelp = execFileSync(process.execPath, [CLI_ENTRY, 'agy', 'restart', '--help', '--no-update-check'], {
    encoding: 'utf8',
  });
  assert.match(restartHelp, /Usage: contextuate agy restart \[options\]/);
  assert.match(restartHelp, /--delay <secs>/);
});

test('registerAgySubcommand supports extensible subcommands with custom flags and positionals', async () => {
  registerAgySubcommand({
    name: 'demo-ext',
    summary: 'Demo extension subcommand',
    parseArgs: (argv) => ({ target: argv[0] || '', flag: argv.includes('--custom') }),
    run: async (opts) => ({ ok: true, echoed: opts }),
  });

  try {
    const parsed = parseAgyArgs(['demo-ext', 'my-item', '--custom']);
    assert.equal(parsed.action, 'demo-ext');
    assert.equal(parsed.target, 'my-item');
    assert.equal(parsed.flag, true);

    const res = await runAgy(parsed.action, parsed);
    assert.equal(res.ok, true);
    assert.equal(res.echoed.target, 'my-item');
    assert.equal(res.echoed.flag, true);

    const helpParsed = parseAgyArgs(['demo-ext', '--help']);
    assert.equal(helpParsed.help, true);
    assert.equal(helpParsed.action, 'demo-ext');

    await assert.rejects(() => runAgy('no-such-cmd', {}), /demo-ext/);
  } finally {
    AGY_SUBCOMMANDS.delete('demo-ext');
  }
});
