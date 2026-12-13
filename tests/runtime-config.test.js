import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MIN_UPDATE_INTERVAL_MIN,
  clampUpdateInterval,
  ensureUserConfig,
  loadUserConfig,
  maybeCheckForUpdate,
} from '../cli/runtime-config.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctxu8-runtime-cfg-'));
}

test('clampUpdateInterval enforces 10-minute floor and defaults invalid values', () => {
  assert.equal(clampUpdateInterval(1), MIN_UPDATE_INTERVAL_MIN);
  assert.equal(clampUpdateInterval(5), MIN_UPDATE_INTERVAL_MIN);
  assert.equal(clampUpdateInterval(10), 10);
  assert.equal(clampUpdateInterval(60), 60);
  assert.equal(clampUpdateInterval(0), 1440);
  assert.equal(clampUpdateInterval(-5), 1440);
});

test('ensureUserConfig creates ~/.contextuate/config.json with runtime metadata and clamps low interval', () => {
  const dir = makeTmpDir();
  try {
    const cfgPath = path.join(dir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ updates: { intervalMinutes: 1 } }), 'utf8');

    const { config } = ensureUserConfig({ configPath: cfgPath });
    assert.equal(config.runtime.platform, process.platform);
    assert.equal(config.runtime.nodePath, process.execPath);
    assert.equal(config.updates.intervalMinutes, MIN_UPDATE_INTERVAL_MIN);
    assert.equal(config.hooks.sessionGuard.enabled, true);
    assert.equal(config.hooks.sessionGuard.stages.PreInvocation, true);
    assert.equal(config.hooks.sessionGuard.stages.PreToolUse, true);
    assert.equal(config.hooks.sessionGuard.settings.modelGuard, true);
    assert.equal(config.hooks.sessionGuard.settings.staleCacheMode, 'nudge');
    assert.equal(config.hooks.sessionGuard.settings.contextCeilingMode, 'nudge');
    assert.equal(config.hooks.sessionGuard.settings.staleCacheLargeThreadIdleMinutes, 60);

    const onDisk = loadUserConfig(cfgPath);
    assert.equal(onDisk.updates.intervalMinutes, MIN_UPDATE_INTERVAL_MIN);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('maybeCheckForUpdate throttles within interval, clamps 1-min override on disk, and detects newer version', async () => {
  const dir = makeTmpDir();
  try {
    const cfgPath = path.join(dir, 'config.json');
    const t0 = Date.parse('2026-12-08T12:00:00Z');
    let fetches = 0;

    // First check runs and detects 9.9.9 > 3.2.0
    const r1 = await maybeCheckForUpdate({
      configPath: cfgPath,
      currentVersion: '3.2.0',
      nowMs: t0,
      fetchLatest: async () => {
        fetches += 1;
        return '9.9.9';
      },
    });
    assert.equal(r1.checked, true);
    assert.equal(r1.updateAvailable, true);
    assert.equal(r1.latestVersion, '9.9.9');
    assert.equal(fetches, 1);

    // User tries to set intervalMinutes: 1 -> clamped to 10m and throttled at +5m
    const disk = loadUserConfig(cfgPath);
    disk.updates.intervalMinutes = 1;
    fs.writeFileSync(cfgPath, JSON.stringify(disk), 'utf8');

    const r2 = await maybeCheckForUpdate({
      configPath: cfgPath,
      currentVersion: '3.2.0',
      nowMs: t0 + 5 * 60_000,
      fetchLatest: async () => {
        fetches += 1;
        return '9.9.9';
      },
    });
    assert.equal(r2.checked, false);
    assert.equal(r2.clamped, true);
    assert.equal(r2.reason, 'throttled');
    assert.equal(fetches, 1);
    assert.equal(loadUserConfig(cfgPath).updates.intervalMinutes, MIN_UPDATE_INTERVAL_MIN);

    // At +11m (past 10m floor), check runs again
    const r3 = await maybeCheckForUpdate({
      configPath: cfgPath,
      currentVersion: '3.2.0',
      nowMs: t0 + 11 * 60_000,
      fetchLatest: async () => {
        fetches += 1;
        return '9.9.9';
      },
    });
    assert.equal(r3.checked, true);
    assert.equal(fetches, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('security defaults regression gate: guards default ON, autoUpdate defaults OFF, interval floor >= 10m', () => {
  const dir = makeTmpDir();
  try {
    const cfgPath = path.join(dir, 'config.json');
    const { config } = ensureUserConfig({ configPath: cfgPath });
    assert.equal(config.hooks.sessionGuard.enabled, true);
    assert.equal(config.hooks.sessionGuard.stages.PreInvocation, true);
    assert.equal(config.hooks.sessionGuard.stages.PreToolUse, true);
    assert.equal(config.hooks.sessionGuard.settings.modelGuard, true);
    assert.equal(config.hooks.sessionGuard.settings.fanoutGuard, true);
    assert.equal(config.hooks.sessionGuard.settings.tamperGuard, true);
    assert.equal(config.updates.autoUpdate, false);
    assert.ok(MIN_UPDATE_INTERVAL_MIN >= 10);
    assert.ok(fs.existsSync(path.join(dir, 'README.md')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runConfig supports get, disable, enable, and clamped set on ~/.contextuate/config.json', async () => {
  const { runConfig } = await import('../cli/runtime-config.mjs');
  const dir = makeTmpDir();
  try {
    const cfgPath = path.join(dir, 'config.json');
    const dis = runConfig(
      { action: 'disable', key: 'hooks.sessionGuard.settings.modelGuard' },
      { configPath: cfgPath, silent: true }
    );
    assert.equal(dis.ok, true);
    assert.equal(dis.value, false);

    const got = runConfig(
      { action: 'get', key: 'hooks.sessionGuard.settings.modelGuard' },
      { configPath: cfgPath, silent: true }
    );
    assert.equal(got.value, false);

    const clamped = runConfig(
      { action: 'set', key: 'updates.intervalMinutes', value: '1' },
      { configPath: cfgPath, silent: true }
    );
    assert.equal(clamped.ok, true);
    assert.equal(clamped.value, MIN_UPDATE_INTERVAL_MIN);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
