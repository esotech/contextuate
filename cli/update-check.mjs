import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const GITHUB_RELEASE_URL = 'https://api.github.com/repos/esotech/contextuate/releases/latest';
export const NPM_LATEST_URL = 'https://registry.npmjs.org/@esotech%2Fcontextuate/latest';
export const DEFAULT_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 1500;

export function compareSemver(a, b) {
  const parse = (v) => {
    const clean = String(v || '').trim().replace(/^v/i, '').split('-')[0];
    const parts = clean.split('.').map((n) => (/^\d+$/.test(n) ? Number.parseInt(n, 10) : 0));
    while (parts.length < 3) parts.push(0);
    return parts.slice(0, 3);
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

function isValidSemver(v) {
  return /^\d+\.\d+\.\d+$/.test(String(v || '').trim().replace(/^v/i, '').split('-')[0]);
}

export function defaultUpdateStatePath(homeDir = os.homedir(), env = process.env) {
  const override = (env.CONTEXTUATE_UPDATE_STATE_PATH || '').trim();
  if (override) return override;
  const cacheRoot = (env.XDG_CACHE_HOME || '').trim() || path.join(homeDir, '.cache');
  return path.join(cacheRoot, 'contextuate', 'update-state.json');
}

function isTruthyEnv(val) {
  const s = String(val || '').trim().toLowerCase();
  return Boolean(s && s !== '0' && s !== 'false' && s !== 'no');
}

export function shouldSkipUpdateCheck({ argv = [], env = process.env, command = '' } = {}) {
  if (isTruthyEnv(env.CI) || isTruthyEnv(env.CONTEXTUATE_NO_UPDATE_CHECK)) return true;
  if (!command) return true;
  const skipFlags = new Set(['--quiet', '-q', '--no-update-check', '--_worker', '-h', '--help', '-v', '--version']);
  if (skipFlags.has(command)) return true;
  return argv.some((arg) => skipFlags.has(arg));
}

function readState(statePath) {
  try {
    const data = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {}
  return {};
}

function writeState(statePath, state) {
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, statePath);
  } catch {}
}

export async function fetchLatestRelease({ fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== 'function') return null;

  try {
    const res = await fetchImpl(GITHUB_RELEASE_URL, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'esotech-contextuate-cli',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res && res.ok) {
      const data = await res.json();
      const version = String(data?.tag_name || '').trim().replace(/^v/i, '');
      if (isValidSemver(version)) {
        const assets = Array.isArray(data?.assets) ? data.assets : [];
        const tgzAsset = assets.find(
          (a) => typeof a?.browser_download_url === 'string' && /\.t(ar\.)?gz$/i.test(a.browser_download_url)
        );
        return {
          version,
          tarballUrl: tgzAsset ? tgzAsset.browser_download_url : null,
          source: 'github',
        };
      }
    }
  } catch {}

  try {
    const res = await fetchImpl(NPM_LATEST_URL, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res && res.ok) {
      const data = await res.json();
      const version = String(data?.version || '').trim();
      if (isValidSemver(version)) {
        return {
          version,
          tarballUrl: typeof data?.dist?.tarball === 'string' ? data.dist.tarball : null,
          source: 'npm',
        };
      }
    }
  } catch {}

  return null;
}

function defaultRunNpmInstall(spec) {
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npmBin, ['install', '-g', spec], {
    stdio: 'inherit',
    ...(process.platform === 'win32' ? { shell: true } : {}),
  });
}

function defaultRunHooksResync({ homeDir = os.homedir(), env = process.env } = {}) {
  const shimName = process.platform === 'win32' ? 'ctxu8.cmd' : 'ctxu8';
  const shimPath = path.join(homeDir, '.contextuate', 'bin', shimName);
  const bin = fs.existsSync(shimPath) ? shimPath : shimName;
  const args = ['hooks', 'install', '--harness', 'antigravity', '--no-update-check'];
  if (path.resolve(homeDir) !== path.resolve(os.homedir())) {
    args.push('--home', homeDir);
  }
  execFileSync(bin, args, {
    stdio: 'ignore',
    env: { ...env, CONTEXTUATE_NO_UPDATE_CHECK: '1' },
    ...(process.platform === 'win32' ? { shell: true } : {}),
  });
}

async function defaultPromptFn(message, stderr) {
  const rl = readline.createInterface({ input: process.stdin, output: stderr });
  try {
    return await rl.question(message);
  } finally {
    rl.close();
  }
}

export async function maybeCheckForUpdate(options = {}) {
  const env = options.env || process.env;
  const argv = options.argv || [];
  const command = options.command || '';
  const currentVersion = String(options.currentVersion || '0.0.0');

  if (shouldSkipUpdateCheck({ argv, env, command })) {
    return { skipped: true, prompted: false };
  }

  const pkgRoot = options.pkgRoot || path.resolve(__dirname, '..');
  const homeDir = options.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const statePath = options.statePath || defaultUpdateStatePath(homeDir, env);
  const nowMs = options.nowMs === undefined ? Date.now() : Number(options.nowMs);
  const intervalRaw = Number.parseInt(String(env.CONTEXTUATE_UPDATE_CHECK_INTERVAL_MS || ''), 10);
  const checkIntervalMs =
    options.checkIntervalMs !== undefined
      ? Number(options.checkIntervalMs)
      : Number.isFinite(intervalRaw) && intervalRaw >= 0
        ? intervalRaw
        : DEFAULT_CHECK_INTERVAL_MS;

  const stderr = options.stderr || process.stderr;
  const state = readState(statePath);
  const lastCheckedAt = Number(state.lastCheckedAt || 0);

  let latestVersion = state.latestKnownVersion || null;
  let tarballUrl = state.latestTarballUrl || null;
  let checkedRemote = false;

  if (!lastCheckedAt || nowMs - lastCheckedAt >= checkIntervalMs) {
    checkedRemote = true;
    const latest = await fetchLatestRelease({
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
    });
    state.lastCheckedAt = nowMs;
    if (latest) {
      latestVersion = latest.version;
      tarballUrl = latest.tarballUrl || null;
      state.latestKnownVersion = latestVersion;
      state.latestTarballUrl = tarballUrl;
    } else {
      writeState(statePath, state);
      return { skipped: false, checkedRemote: true, updateAvailable: false, prompted: false };
    }
  }

  if (!latestVersion || compareSemver(latestVersion, currentVersion) <= 0) {
    if (checkedRemote) writeState(statePath, state);
    return { skipped: false, checkedRemote, updateAvailable: false, prompted: false };
  }

  const lastPrompted = String(state.lastPromptedVersion || '');
  if (lastPrompted && compareSemver(latestVersion, lastPrompted) <= 0) {
    if (checkedRemote) writeState(statePath, state);
    return {
      skipped: false,
      checkedRemote,
      updateAvailable: true,
      prompted: false,
      version: latestVersion,
    };
  }

  // Record lastPromptedVersion immediately so the user is asked at most once per version.
  state.lastPromptedVersion = latestVersion;
  writeState(statePath, state);

  const isGitCheckout =
    options.isGitCheckout !== undefined
      ? Boolean(options.isGitCheckout)
      : fs.existsSync(path.join(pkgRoot, '.git'));

  if (isGitCheckout) {
    stderr.write(
      `[contextuate] Update available: v${currentVersion} -> v${latestVersion} (local git checkout — run "git pull" to update).\n`
    );
    return {
      skipped: false,
      checkedRemote,
      updateAvailable: true,
      prompted: true,
      mode: 'git-checkout',
      version: latestVersion,
    };
  }

  const isTTY =
    options.isTTY !== undefined
      ? Boolean(options.isTTY)
      : Boolean(process.stdin.isTTY && process.stderr.isTTY);

  if (!isTTY) {
    stderr.write(
      `[contextuate] Update available: v${currentVersion} -> v${latestVersion}. Run: npm install -g @esotech/contextuate@latest\n`
    );
    return {
      skipped: false,
      checkedRemote,
      updateAvailable: true,
      prompted: true,
      mode: 'non-tty',
      version: latestVersion,
    };
  }

  const promptFn = options.promptFn || defaultPromptFn;
  const runNpmInstall = options.runNpmInstall || defaultRunNpmInstall;
  let answer = '';
  try {
    answer = await promptFn(
      `Update available: contextuate v${currentVersion} -> v${latestVersion}. Update now? [y/N] `,
      stderr
    );
  } catch {
    return {
      skipped: false,
      checkedRemote,
      updateAvailable: true,
      prompted: true,
      accepted: false,
      installed: false,
      version: latestVersion,
    };
  }

  const accepted = /^\s*y(?:es)?\s*$/i.test(String(answer || ''));
  if (!accepted) {
    return {
      skipped: false,
      checkedRemote,
      updateAvailable: true,
      prompted: true,
      accepted: false,
      installed: false,
      version: latestVersion,
    };
  }

  let installed = false;
  let usedTarball = false;
  try {
    runNpmInstall(`@esotech/contextuate@${latestVersion}`);
    installed = true;
  } catch {
    if (tarballUrl) {
      try {
        runNpmInstall(tarballUrl);
        installed = true;
        usedTarball = true;
      } catch {}
    }
  }

  let resyncedHooks = false;
  if (installed) {
    stderr.write(`[contextuate] Updated to v${latestVersion}.\n`);
    const agyScriptPath = path.join(homeDir, '.gemini', 'config', 'scripts', 'session-guard.mjs');
    if (fs.existsSync(agyScriptPath)) {
      const runHooksResync = options.runHooksResync || defaultRunHooksResync;
      try {
        runHooksResync({ homeDir, env });
        resyncedHooks = true;
        stderr.write(`[contextuate] Re-synced Antigravity hooks and bundled skills.\n`);
      } catch {
        stderr.write(
          `[contextuate] Run "ctxu8 hooks install --harness antigravity" to re-sync hooks and bundled skills.\n`
        );
      }
    }
  } else {
    stderr.write(
      `[contextuate] Auto-update failed. Run manually: npm install -g @esotech/contextuate@latest\n`
    );
  }

  return {
    skipped: false,
    checkedRemote,
    updateAvailable: true,
    prompted: true,
    accepted: true,
    installed,
    usedTarball,
    resyncedHooks,
    version: latestVersion,
  };
}
