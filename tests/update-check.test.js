import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  compareSemver,
  fetchLatestRelease,
  maybeCheckForUpdate,
  shouldSkipUpdateCheck,
} from '../cli/update-check.mjs';

function makeTempDir(prefix = 'ctx-upd-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBufStream() {
  let out = '';
  return {
    write(chunk) {
      out += String(chunk);
    },
    text() {
      return out;
    },
  };
}

test('compareSemver orders patch, minor, major, and v-prefixed versions cleanly', () => {
  assert.equal(compareSemver('3.1.0', '3.0.1'), 1);
  assert.equal(compareSemver('v3.0.10', '3.0.9'), 1);
  assert.equal(compareSemver('3.0.1', '3.0.1'), 0);
  assert.equal(compareSemver('3.0.0', '3.1.0'), -1);
});

test('shouldSkipUpdateCheck respects CI, env opt-out, and quiet/help flags', () => {
  assert.equal(shouldSkipUpdateCheck({ command: 'check-budgets', env: { CI: 'true' } }), true);
  assert.equal(
    shouldSkipUpdateCheck({ command: 'check-budgets', env: { CONTEXTUATE_NO_UPDATE_CHECK: '1' } }),
    true
  );
  assert.equal(
    shouldSkipUpdateCheck({ command: 'check-budgets', argv: ['--quiet'], env: {} }),
    true
  );
  assert.equal(
    shouldSkipUpdateCheck({ command: 'check-budgets', argv: ['--no-update-check'], env: {} }),
    true
  );
  assert.equal(shouldSkipUpdateCheck({ command: '--version', env: {} }), true);
  assert.equal(shouldSkipUpdateCheck({ command: 'check-budgets', argv: ['check-budgets'], env: {} }), false);
});

test('fetchLatestRelease prefers GitHub Releases and falls back to npm registry', async () => {
  const ghFetch = async (url) => {
    assert.match(url, /api\.github\.com/);
    return {
      ok: true,
      async json() {
        return {
          tag_name: 'v3.2.0',
          assets: [{ browser_download_url: 'https://example.com/esotech-contextuate-3.2.0.tgz' }],
        };
      },
    };
  };
  const ghRes = await fetchLatestRelease({ fetchImpl: ghFetch });
  assert.deepEqual(ghRes, {
    version: '3.2.0',
    tarballUrl: 'https://example.com/esotech-contextuate-3.2.0.tgz',
    source: 'github',
  });

  const npmFallbackFetch = async (url) => {
    if (url.includes('api.github.com')) return { ok: false };
    return {
      ok: true,
      async json() {
        return { version: '3.2.1', dist: { tarball: 'https://registry.example/3.2.1.tgz' } };
      },
    };
  };
  const npmRes = await fetchLatestRelease({ fetchImpl: npmFallbackFetch });
  assert.deepEqual(npmRes, {
    version: '3.2.1',
    tarballUrl: 'https://registry.example/3.2.1.tgz',
    source: 'npm',
  });
});

test('maybeCheckForUpdate prompts once per unseen version and re-prompts only when a newer version ships', async () => {
  const tmp = makeTempDir();
  const statePath = path.join(tmp, 'update-state.json');
  try {
    let remoteVersion = 'v3.1.0';
    let prompts = 0;
    const fetchMock = async () => ({
      ok: true,
      async json() {
        return { tag_name: remoteVersion, assets: [] };
      },
    });

    // 1st run for 3.1.0 -> prompts once and stores lastPromptedVersion=3.1.0
    const r1 = await maybeCheckForUpdate({
      currentVersion: '3.0.1',
      command: 'check-budgets',
      argv: ['check-budgets'],
      env: {},
      statePath,
      nowMs: 1_000_000,
      checkIntervalMs: 0,
      isGitCheckout: false,
      isTTY: true,
      stderr: makeBufStream(),
      fetchImpl: fetchMock,
      promptFn: async () => {
        prompts++;
        return 'n';
      },
    });
    assert.equal(r1.prompted, true);
    assert.equal(r1.accepted, false);
    assert.equal(prompts, 1);

    // 2nd run for same 3.1.0 -> does NOT re-prompt
    const r2 = await maybeCheckForUpdate({
      currentVersion: '3.0.1',
      command: 'check-budgets',
      argv: ['check-budgets'],
      env: {},
      statePath,
      nowMs: 2_000_000,
      checkIntervalMs: 0,
      isGitCheckout: false,
      isTTY: true,
      stderr: makeBufStream(),
      fetchImpl: fetchMock,
      promptFn: async () => {
        prompts++;
        return 'n';
      },
    });
    assert.equal(r2.prompted, false);
    assert.equal(prompts, 1);

    // New release 3.2.0 arrives -> prompts once more
    remoteVersion = 'v3.2.0';
    const r3 = await maybeCheckForUpdate({
      currentVersion: '3.0.1',
      command: 'check-budgets',
      argv: ['check-budgets'],
      env: {},
      statePath,
      nowMs: 3_000_000,
      checkIntervalMs: 0,
      isGitCheckout: false,
      isTTY: true,
      stderr: makeBufStream(),
      fetchImpl: fetchMock,
      promptFn: async () => {
        prompts++;
        return 'n';
      },
    });
    assert.equal(r3.prompted, true);
    assert.equal(r3.version, '3.2.0');
    assert.equal(prompts, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('maybeCheckForUpdate runs npm install on acceptance with tarball fallback, handles git checkouts, and fails open offline', async () => {
  const tmp = makeTempDir();
  const statePath = path.join(tmp, 'update-state.json');
  try {
    const installedSpecs = [];
    const stderr = makeBufStream();
    const tarballFetch = async () => ({
      ok: true,
      async json() {
        return {
          tag_name: 'v3.1.0',
          assets: [{ browser_download_url: 'https://github.com/esotech/contextuate/releases/download/v3.1.0/esotech-contextuate-3.1.0.tgz' }],
        };
      },
    });

    const installRes = await maybeCheckForUpdate({
      currentVersion: '3.0.1',
      command: 'hooks',
      argv: ['hooks', 'status'],
      env: {},
      homeDir: tmp,
      statePath,
      nowMs: 1_000_000,
      isGitCheckout: false,
      isTTY: true,
      stderr,
      fetchImpl: tarballFetch,
      promptFn: async () => 'y',
      runNpmInstall: (spec) => {
        installedSpecs.push(spec);
        if (!spec.endsWith('.tgz')) throw new Error('npm 404');
      },
    });
    assert.equal(installRes.accepted, true);
    assert.equal(installRes.installed, true);
    assert.equal(installRes.usedTarball, true);
    assert.deepEqual(installedSpecs, [
      '@esotech/contextuate@3.1.0',
      'https://github.com/esotech/contextuate/releases/download/v3.1.0/esotech-contextuate-3.1.0.tgz',
    ]);
    assert.match(stderr.text(), /Updated to v3\.1\.0/);

    // Local .git checkout warns with `git pull` instead of invoking npm install -g
    const gitState = path.join(tmp, 'git-state.json');
    const gitStderr = makeBufStream();
    let npmCalled = false;
    const gitRes = await maybeCheckForUpdate({
      currentVersion: '3.0.1',
      command: 'check-budgets',
      argv: ['check-budgets'],
      env: {},
      statePath: gitState,
      nowMs: 1_000_000,
      isGitCheckout: true,
      isTTY: true,
      stderr: gitStderr,
      fetchImpl: tarballFetch,
      runNpmInstall: () => {
        npmCalled = true;
      },
    });
    assert.equal(gitRes.mode, 'git-checkout');
    assert.equal(npmCalled, false);
    assert.match(gitStderr.text(), /git pull/);

    // Network offline fails open silently
    const offState = path.join(tmp, 'offline-state.json');
    const offRes = await maybeCheckForUpdate({
      currentVersion: '3.0.1',
      command: 'check-budgets',
      argv: ['check-budgets'],
      env: {},
      statePath: offState,
      nowMs: 1_000_000,
      isGitCheckout: false,
      isTTY: true,
      stderr: makeBufStream(),
      fetchImpl: async () => {
        throw new Error('ENETUNREACH');
      },
    });
    assert.equal(offRes.updateAvailable, false);
    assert.equal(offRes.prompted, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('maybeCheckForUpdate re-syncs Antigravity hooks and skills after upgrade only when already installed', async () => {
  const tmp = makeTempDir('ctx-upd-resync-');
  const installedHome = path.join(tmp, 'home-installed');
  const freshHome = path.join(tmp, 'home-fresh');
  try {
    const fetchMock = async () => ({
      ok: true,
      async json() {
        return { tag_name: 'v3.4.0', assets: [] };
      },
    });

    // Case 1: session-guard.mjs already installed -> resync runs after npm upgrade
    const scriptPath = path.join(installedHome, '.gemini', 'config', 'scripts', 'session-guard.mjs');
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(scriptPath, '// old guard\n', 'utf8');

    const resyncCalls = [];
    const stderr1 = makeBufStream();
    const r1 = await maybeCheckForUpdate({
      currentVersion: '3.3.0',
      command: 'hooks',
      argv: ['hooks', 'status'],
      env: {},
      homeDir: installedHome,
      statePath: path.join(tmp, 'state-1.json'),
      nowMs: 1_000_000,
      isGitCheckout: false,
      isTTY: true,
      stderr: stderr1,
      fetchImpl: fetchMock,
      promptFn: async () => 'y',
      runNpmInstall: () => {},
      runHooksResync: (opts) => {
        resyncCalls.push(opts.homeDir);
      },
    });
    assert.equal(r1.installed, true);
    assert.equal(r1.resyncedHooks, true);
    assert.deepEqual(resyncCalls, [installedHome]);
    assert.match(stderr1.text(), /Re-synced Antigravity hooks and bundled skills/);

    // Case 2: session-guard.mjs not installed -> resync is NOT invoked
    const freshCalls = [];
    const stderr2 = makeBufStream();
    const r2 = await maybeCheckForUpdate({
      currentVersion: '3.3.0',
      command: 'check-budgets',
      argv: ['check-budgets'],
      env: {},
      homeDir: freshHome,
      statePath: path.join(tmp, 'state-2.json'),
      nowMs: 1_000_000,
      isGitCheckout: false,
      isTTY: true,
      stderr: stderr2,
      fetchImpl: fetchMock,
      promptFn: async () => 'y',
      runNpmInstall: () => {},
      runHooksResync: (opts) => {
        freshCalls.push(opts.homeDir);
      },
    });
    assert.equal(r2.installed, true);
    assert.equal(r2.resyncedHooks, false);
    assert.deepEqual(freshCalls, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
