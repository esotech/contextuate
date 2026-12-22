import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runLinkAgents } from '../cli/link-agents.mjs';
import { runCheckBudgets } from '../cli/check-budgets.mjs';
import { runDebtSweep } from '../cli/debt-sweep.mjs';
import { runIndexRepo } from '../cli/index-repo.mjs';
import {
  SKILL_MARKER_FILE,
  antigravityPaths,
  isNodeInNonInteractivePath,
  resyncInstalledAntigravityHooks,
  runHooks,
} from '../cli/hooks.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'contextuate-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'core.hooksPath', '.git/hooks'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
}

test('link-agents projects skills and agents across harnesses, enforces bans, and supports --claude-shim & --agy-json', () => {
  const tmp = makeTempDir('ctx-link-');
  try {
    writeFile(tmp, 'AGENTS.md', '# Test Repo\n');
    writeFile(
      tmp,
      '.agents/skills/demo-skill/SKILL.md',
      '---\nname: demo-skill\ndescription: Short demo skill.\n---\n\n# Demo\n'
    );
    writeFile(
      tmp,
      '.agents/agents/diff-critic.md',
      '---\nname: diff-critic\ndescription: Read-only diff reviewer.\ndisallowedTools: [Edit, Write]\n---\n\nReview git diff only.\n'
    );
    writeFile(
      tmp,
      '.agents/agents/builder.md',
      '---\nname: builder\ndescription: Implements code changes.\n---\n\nImplement cleanly.\n'
    );

    const res = runLinkAgents(tmp, { claudeShim: true, agyJson: true, quiet: true });
    assert.equal(res.ok, true);
    assert.deepEqual(res.skills, ['demo-skill']);
    assert.deepEqual(res.agents, ['builder', 'diff-critic']);

    // Check CLAUDE.md 1-line shim
    assert.equal(fs.readFileSync(path.join(tmp, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');

    // Check Codex sandbox_mode
    const criticToml = fs.readFileSync(path.join(tmp, '.codex/agents/diff-critic.toml'), 'utf8');
    assert.match(criticToml, /sandbox_mode = "read-only"/);
    const builderToml = fs.readFileSync(path.join(tmp, '.codex/agents/builder.toml'), 'utf8');
    assert.match(builderToml, /sandbox_mode = "workspace-write"/);

    // Check Antigravity 2.0 JSON toolNames
    const agyCritic = JSON.parse(fs.readFileSync(path.join(tmp, '.antigravity/agents/diff-critic.json'), 'utf8'));
    assert.equal(agyCritic.readOnly, true);
    assert.deepEqual(agyCritic.toolNames, ['read_file', 'search_web', 'send_message']);
    const agyBuilder = JSON.parse(fs.readFileSync(path.join(tmp, '.antigravity/agents/builder.json'), 'utf8'));
    assert.equal(agyBuilder.readOnly, false);
    assert.ok(agyBuilder.toolNames.includes('edit_file'));
    assert.ok(agyBuilder.toolNames.includes('run_command'));

    // Check --check passes cleanly
    const checkOk = runLinkAgents(tmp, { check: true, claudeShim: true, agyJson: true, quiet: true });
    assert.equal(checkOk.ok, true);
    assert.equal(checkOk.drift.length, 0);

    // Simulate drift and confirm --check fails
    fs.writeFileSync(path.join(tmp, 'CLAUDE.md'), '# stale\n');
    const checkDrift = runLinkAgents(tmp, { check: true, claudeShim: true, agyJson: true, quiet: true });
    assert.equal(checkDrift.ok, false);
    assert.ok(checkDrift.drift.includes('CLAUDE.md'));

    // Delete source agent and verify pruning
    fs.unlinkSync(path.join(tmp, '.agents/agents/builder.md'));
    const pruned = runLinkAgents(tmp, { claudeShim: true, agyJson: true, quiet: true });
    assert.equal(pruned.ok, true);
    assert.equal(fs.existsSync(path.join(tmp, '.codex/agents/builder.toml')), false);
    assert.equal(fs.existsSync(path.join(tmp, '.antigravity/agents/builder.json')), false);

    // Hard-fail on forbidden tools: frontmatter
    writeFile(
      tmp,
      '.agents/agents/bad-agent.md',
      '---\nname: bad-agent\ndescription: Broken.\ntools: [Read, Bash]\n---\n\nBody.\n'
    );
    assert.throws(
      () => runLinkAgents(tmp, { quiet: true }),
      /forbidden frontmatter key "tools"/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('check-budgets validates this repository and catches budget violations & collisions', () => {
  // Self-check on Contextuate v3 itself
  const selfRes = runCheckBudgets(REPO_ROOT, { quiet: true });
  assert.equal(selfRes.ok, true, `Self check-budgets failed: ${selfRes.errors.join('; ')}`);
  assert.ok(selfRes.checked.length >= 5, 'Expected AGENTS.md + all 4 shipped skills checked');

  const tmp = makeTempDir('ctx-budget-');
  const globalDir = makeTempDir('ctx-global-');
  try {
    writeFile(tmp, 'AGENTS.md', 'a'.repeat(7000));
    writeFile(
      tmp,
      '.agents/skills/oversized/SKILL.md',
      `---\nname: oversized\ndescription: ${'x'.repeat(250)}\n---\n\n${'b'.repeat(4000)}\n`
    );
    writeFile(
      tmp,
      '.agents/agents/huge.md',
      `---\nname: huge\ndescription: Too large.\ntools: [Read]\n---\n\n${'c'.repeat(3000)}\n`
    );
    writeFile(globalDir, 'oversized/SKILL.md', '---\nname: oversized\ndescription: Global.\n---\n\nHi\n');
    const globalInstructions = writeFile(globalDir, 'GLOBAL.md', 'g'.repeat(24500));

    const res = runCheckBudgets(tmp, {
      globalFile: globalInstructions,
      globalSkillsDir: globalDir,
      quiet: true,
    });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('AGENTS.md')));
    assert.ok(res.errors.some((e) => e.includes('description is 250 chars')));
    assert.ok(res.errors.some((e) => e.includes('body is')));
    assert.ok(res.errors.some((e) => e.includes('Skill name collision')));
    assert.ok(res.errors.some((e) => e.includes('forbidden frontmatter key "tools"')));
    assert.ok(res.errors.some((e) => e.includes('Global instructions')));

    // Library mode allows 7 KB AGENTS.md
    const libRes = runCheckBudgets(tmp, { library: true, quiet: true });
    assert.equal(libRes.errors.some((e) => e.includes('AGENTS.md')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(globalDir, { recursive: true, force: true });
  }
});

test('debt-sweep detects unlinked workarounds, tracked tags, long switches, mega-files, and duplicate symbols', () => {
  const tmp = makeTempDir('ctx-debt-');
  try {
    initGitRepo(tmp);
    writeFile(
      tmp,
      'src/a.js',
      [
        '// TODO: quick fix for now',
        '// WORKAROUND(acme/app#42): temporary until v2 API ships',
        'export class SharedModel {}',
        'function route(x) {',
        '  switch (x) {',
        '    case 1: return 1;',
        '    case 2: return 2;',
        '    case 3: return 3;',
        '    case 4: return 4;',
        '    case 5: return 5;',
        '    case 6: return 6;',
        '    case 7: return 7;',
        '    case 8: return 8;',
        '  }',
        '}',
      ].join('\n')
    );
    writeFile(tmp, 'src/b.js', 'export class SharedModel {}\n' + '// filler\n'.repeat(6000));
    writeFile(tmp, 'src/bundle.min.js', '// TODO: minified\n' + 'x'.repeat(2000));

    execFileSync('git', ['add', '.'], { cwd: tmp });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: tmp });

    const res = runDebtSweep(tmp, { strict: true, quiet: true });
    assert.equal(res.ok, false); // strict fails when an unlinked marker is present
    assert.equal(res.unlinkedComments.length, 1);
    assert.equal(res.linkedWorkarounds.length, 1);
    assert.equal(res.longSwitches.length, 1);
    assert.equal(res.megaFiles.length, 1);
    assert.equal(res.dupSymbols.length, 1);
    assert.equal(res.dupSymbols[0].name, 'SharedModel');

    // Clean prose comment ("shim for") must not trigger, while Allman switch & untracked --diff do
    writeFile(tmp, 'src/clean.js', '// Optional 1-line CLAUDE.md shim for Projects workspaces\n');
    writeFile(
      tmp,
      'src/allman.js',
      [
        'function allmanRoute(v)',
        '{',
        '  switch (v)',
        '  {',
        '    case 1: return 1;',
        '    case 2: return 2;',
        '    case 3: return 3;',
        '    case 4: return 4;',
        '    case 5: return 5;',
        '    case 6: return 6;',
        '    case 7: return 7;',
        '    case 8: return 8;',
        '  }',
        '}',
      ].join('\n')
    );
    writeFile(tmp, 'src/untracked_note.js', '// TODO: follow up on untracked file\nexport const u = 1;\n');
    const diffRes = runDebtSweep(tmp, { diff: true, diffRef: 'HEAD', strict: true, quiet: true });
    assert.equal(diffRes.ok, false);
    assert.equal(diffRes.unlinkedComments.length, 1);
    assert.match(diffRes.unlinkedComments[0], /src\/untracked_note\.js:1/);
    assert.equal(diffRes.longSwitches.length, 1);
    assert.match(diffRes.longSwitches[0], /src\/allman\.js:3 \(8 cases\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('debt-sweep --strict passes cleanly on contextuate repository itself', () => {
  const selfSweep = runDebtSweep(REPO_ROOT, { strict: true, quiet: true });
  assert.equal(selfSweep.ok, true, `Unexpected unlinked comments: ${selfSweep.unlinkedComments.join('; ')}`);
  assert.equal(selfSweep.unlinkedComments.length, 0);
});

test('index-repo generates <= 8 KB codebase_index.md, updates .ignore, and installs git hooks', () => {
  const tmp = makeTempDir('ctx-index-');
  try {
    initGitRepo(tmp);
    writeFile(tmp, 'AGENTS.md', '# Repo\n');
    writeFile(tmp, 'src/util.mjs', 'export function helperOne() {}\nexport class DupType {}\n');
    writeFile(tmp, 'src/other.mjs', 'export class DupType {}\n');
    execFileSync('git', ['add', '.'], { cwd: tmp });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: tmp });

    const res = runIndexRepo(tmp, { ensureIgnore: true, installHook: true, quiet: true });
    assert.equal(res.ok, true);
    assert.ok(res.bytes <= 8192);
    assert.equal(res.ignoreUpdated, true);
    assert.equal(res.hooksInstalled.length, 2);

    const md = fs.readFileSync(path.join(tmp, '.cache/codebase_index.md'), 'utf8');
    assert.match(md, /helperOne/);
    assert.match(md, /DupType/);
    assert.match(fs.readFileSync(path.join(tmp, '.ignore'), 'utf8'), /^!\.cache\/$/m);
    const postCheckout = path.join(tmp, '.git/hooks/post-checkout');
    assert.ok(fs.existsSync(postCheckout));
    assert.ok(fs.existsSync(path.join(tmp, '.git/hooks/post-merge')));

    // Verify post-checkout regenerates index even under minimal non-login PATH (POSIX sh)
    if (process.platform !== 'win32') {
      writeFile(tmp, 'src/util.mjs', 'export function helperOne() {}\nexport function helperTwo() {}\nexport class DupType {}\n');
      execFileSync('git', ['add', 'src/util.mjs'], { cwd: tmp });
      execFileSync('git', ['commit', '-q', '-m', 'add helperTwo'], { cwd: tmp });
      fs.unlinkSync(path.join(tmp, '.cache/codebase_index.md'));
      execFileSync('sh', [postCheckout, 'HEAD~1', 'HEAD', '1'], {
        cwd: tmp,
        env: { PATH: '/usr/bin:/bin' },
        stdio: 'ignore',
      });
      const rebuilt = fs.readFileSync(path.join(tmp, '.cache/codebase_index.md'), 'utf8');
      assert.match(rebuilt, /helperTwo/);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('index-repo extracts multi-language helpers/duplicates, indexes untracked files, and progressively compacts <= 8 KB', () => {
  const tmp = makeTempDir('ctx-index-v31-');
  try {
    initGitRepo(tmp);
    writeFile(tmp, '.gitignore', '.cache/\nignored_dir/\n');
    writeFile(tmp, 'src/service.php', "<?php\nclass BillingService {\n  public function computeInvoiceTotal() {}\n  public function init() {}\n}\n");
    writeFile(tmp, 'src/view.jsx', 'export const renderBadge = () => null;\nexport function computeInvoiceTotal() {}\nexport function render() {}\n');
    writeFile(tmp, 'src/helpers.ts', 'export interface AuthContract {}\nexport const verifySignature = (s: string) => s;\n');
    writeFile(tmp, 'pkg/worker.go', 'package worker\ntype QueueWorker struct{}\nfunc DispatchJob() {}\n');
    writeFile(tmp, 'crates/core.rs', 'pub struct TokenBucket;\npub fn refill_tokens() {}\n');
    writeFile(tmp, 'py/tasks.py', 'class RetryPolicy:\n    def schedule_backoff(self):\n        pass\n');

    execFileSync('git', ['add', '.'], { cwd: tmp });
    execFileSync('git', ['commit', '-q', '-m', 'multi-lang'], { cwd: tmp });

    // Brand-new untracked non-ignored file must appear before git add; ignored_dir must not
    writeFile(tmp, 'src/fresh_untracked.ts', 'export const buildFreshPayload = () => ({});\n');
    writeFile(tmp, 'ignored_dir/secret_ignored.ts', 'export const shouldStayHidden = () => null;\n');

    const res = runIndexRepo(tmp, { quiet: true });
    assert.equal(res.ok, true);
    const md = fs.readFileSync(path.join(tmp, '.cache/codebase_index.md'), 'utf8');
    assert.match(md, /computeInvoiceTotal/);
    assert.match(md, /renderBadge/);
    assert.match(md, /verifySignature/);
    assert.match(md, /DispatchJob/);
    assert.match(md, /refill_tokens/);
    assert.match(md, /schedule_backoff/);
    assert.match(md, /buildFreshPayload/);
    assert.equal(md.includes('shouldStayHidden'), false);
    // Non-trivial duplicate function with <file:line>; trivial lifecycle init/render excluded from duplicate radar
    assert.match(md, /`computeInvoiceTotal`: src\/service\.php:3, src\/view\.jsx:2/);
    assert.equal(/`init`:/.test(md), false);
    assert.equal(/`render`:/.test(md), false);

    // Budget enforcement preserves Sections 3 & 4 headers under heavy file load (> 8 KB unfiltered)
    const heavy = makeTempDir('ctx-index-heavy-');
    try {
      initGitRepo(heavy);
      for (let d = 0; d < 28; d++) {
        writeFile(
          heavy,
          `module_group_with_very_long_directory_prefix_${String(d).padStart(2, '0')}/subcomponent_${d}/long_service_implementation_${d}.ts`,
          [
            `export function veryDescriptiveHelperAlpha_${d}() {}`,
            `export function veryDescriptiveHelperBeta_${d}() {}`,
            `export function veryDescriptiveHelperGamma_${d}() {}`,
            `export function veryDescriptiveHelperDelta_${d}() {}`,
            `export function veryDescriptiveHelperEpsilon_${d}() {}`,
            `export function sharedHelperAcrossModules() {}`,
          ].join('\n')
        );
      }
      execFileSync('git', ['add', '.'], { cwd: heavy });
      execFileSync('git', ['commit', '-q', '-m', 'heavy'], { cwd: heavy });

      const heavyRes = runIndexRepo(heavy, { quiet: true });
      assert.equal(heavyRes.ok, true);
      assert.ok(heavyRes.bytes <= 8192, `Expected <= 8192 bytes, got ${heavyRes.bytes}`);
      const heavyMd = fs.readFileSync(path.join(heavy, '.cache/codebase_index.md'), 'utf8');
      assert.match(heavyMd, /^## 3\. Shared Helpers/m);
      assert.match(heavyMd, /^## 4\. Duplicate Symbol Radar/m);
      assert.match(heavyMd, /sharedHelperAcrossModules/);
    } finally {
      fs.rmSync(heavy, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('link-agents win32 copy-mode prunes orphaned generated agent copies and keeps manual files', () => {
  const tmp = makeTempDir('ctx-win-prune-');
  try {
    writeFile(tmp, 'AGENTS.md', '# Win Test\n');
    writeFile(
      tmp,
      '.agents/agents/reviewer.md',
      '---\nname: reviewer\ndescription: Read-only reviewer.\ndisallowedTools: [Edit, Write]\n---\n\nReview only.\n'
    );
    writeFile(
      tmp,
      '.agents/agents/builder.md',
      '---\nname: builder\ndescription: Code builder.\n---\n\nBuild cleanly.\n'
    );

    const initial = runLinkAgents(tmp, { platform: 'win32', harnesses: ['claude'], quiet: true });
    assert.equal(initial.ok, true);
    assert.ok(fs.existsSync(path.join(tmp, '.claude/agents/builder.md')));
    assert.ok(fs.existsSync(path.join(tmp, '.claude/agents/reviewer.md')));

    // Manual unmanaged agent file must remain untouched
    writeFile(tmp, '.claude/agents/manual.md', '---\nname: manual\ndescription: User-authored.\n---\n\nCustom.\n');

    // Remove canonical builder source -> check flags drift, apply removes only builder copy
    fs.unlinkSync(path.join(tmp, '.agents/agents/builder.md'));
    const driftRes = runLinkAgents(tmp, { platform: 'win32', harnesses: ['claude'], check: true, quiet: true });
    assert.equal(driftRes.ok, false);
    assert.ok(driftRes.drift.includes('.claude/agents/builder.md'));
    assert.equal(driftRes.drift.includes('.claude/agents/manual.md'), false);

    const pruned = runLinkAgents(tmp, { platform: 'win32', harnesses: ['claude'], quiet: true });
    assert.equal(pruned.ok, true);
    assert.equal(fs.existsSync(path.join(tmp, '.claude/agents/builder.md')), false);
    assert.equal(fs.existsSync(path.join(tmp, '.claude/agents/reviewer.md')), true);
    assert.equal(fs.existsSync(path.join(tmp, '.claude/agents/manual.md')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('hooks installs named session-guard group, migrates legacy v3.0.0 entries, quotes custom home paths, and uninstalls cleanly', () => {
  const fakeHome = makeTempDir('ctx home with spaces-');
  try {
    // Seed an unrelated top-level group AND a legacy v3.0.0 `hooks.PreInvocation` block with both custom + legacy session-guard.py
    const hooksJson = path.join(fakeHome, '.gemini/config/hooks.json');
    const legacyScript = path.join(fakeHome, '.gemini/config/scripts/session-guard.py');
    fs.mkdirSync(path.dirname(legacyScript), { recursive: true });
    fs.writeFileSync(legacyScript, '# legacy python hook\n', 'utf8');
    fs.writeFileSync(
      hooksJson,
      JSON.stringify(
        {
          'custom-audit': {
            enabled: true,
            PreInvocation: [{ type: 'command', command: 'echo audit', timeout: 2 }],
          },
          hooks: {
            PreInvocation: [
              { command: 'echo custom', timeout: 2 },
              { command: `python3 ${legacyScript}`, timeout: 5 },
            ],
          },
        },
        null,
        2
      )
    );

    const inst = runHooks('install', {
      harness: 'antigravity',
      homeDir: fakeHome,
      checkNodePath: () => true,
      quiet: true,
    });
    assert.equal(inst.ok, true);
    assert.equal(inst.results[0].migratedLegacy, true);
    assert.equal(fs.existsSync(legacyScript), false, 'legacy session-guard.py should be removed');
    assert.ok(fs.existsSync(path.join(fakeHome, '.contextuate', 'config.json')));

    const parsed = JSON.parse(fs.readFileSync(hooksJson, 'utf8'));
    // Unrelated top-level group and unrelated hooks entry preserved
    assert.deepEqual(parsed['custom-audit'], {
      enabled: true,
      PreInvocation: [{ type: 'command', command: 'echo audit', timeout: 2 }],
    });
    assert.equal(parsed.hooks.PreInvocation.length, 1);
    assert.equal(parsed.hooks.PreInvocation[0].command, 'echo custom');

    // Named session-guard group registered with explicit type and quoted path (spaces safe)
    assert.equal(parsed['session-guard'].PreInvocation.length, 1);
    const sgEntry = parsed['session-guard'].PreInvocation[0];
    assert.equal(sgEntry.type, 'command');
    assert.equal(sgEntry.timeout, 5);
    assert.match(sgEntry.command, /^node ".*session-guard\.mjs"$/);

    const chk = runHooks('check', {
      harness: 'antigravity',
      homeDir: fakeHome,
      checkNodePath: () => true,
      quiet: true,
    });
    assert.equal(chk.ok, true);

    // Non-interactive PATH fallback pins process.execPath and emits warning
    const fallbackInst = runHooks('install', {
      harness: 'antigravity',
      homeDir: fakeHome,
      checkNodePath: () => false,
      quiet: true,
    });
    assert.equal(fallbackInst.ok, true);
    assert.equal(fallbackInst.results[0].warnings.length, 1);
    const parsedFallback = JSON.parse(fs.readFileSync(hooksJson, 'utf8'));
    assert.ok(parsedFallback['session-guard'].PreInvocation[0].command.includes(process.execPath));

    const uninst = runHooks('uninstall', {
      harness: 'antigravity',
      homeDir: fakeHome,
      checkNodePath: () => true,
      quiet: true,
    });
    assert.equal(uninst.ok, true);
    const after = JSON.parse(fs.readFileSync(hooksJson, 'utf8'));
    assert.equal(after['session-guard'], undefined);
    assert.deepEqual(after['custom-audit'], {
      enabled: true,
      PreInvocation: [{ type: 'command', command: 'echo audit', timeout: 2 }],
    });
    assert.equal(after.hooks.PreInvocation.length, 1);
    assert.equal(after.hooks.PreInvocation[0].command, 'echo custom');
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('isNodeInNonInteractivePath probes minimal system PATH and verifies it matches execPath', () => {
  if (process.platform === 'win32') return;
  const emptyDir = makeTempDir('ctx-empty-path-');
  const fakeBin = makeTempDir('ctx-fake-node-');
  const prevPath = process.env.PATH;
  try {
    // Empty PATH returns false even when interactive PATH contains node
    assert.equal(isNodeInNonInteractivePath({ env: { PATH: emptyDir } }), false);
    // PATH containing the active node binary returns true
    assert.equal(isNodeInNonInteractivePath({ env: { PATH: path.dirname(process.execPath) } }), true);
    // PATH containing a *different* node binary returns false so install pins process.execPath
    fs.writeFileSync(path.join(fakeBin, 'node'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    assert.equal(isNodeInNonInteractivePath({ env: { PATH: fakeBin } }), false);
    // Adding a fake node dir to process.env.PATH must NOT fool the default minimal-PATH probe
    process.env.PATH = `${fakeBin}:${prevPath || ''}`;
    const expectedSystemHasNode = isNodeInNonInteractivePath({
      env: { PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' },
    });
    assert.equal(isNodeInNonInteractivePath(), expectedSystemHasNode);
  } finally {
    process.env.PATH = prevPath;
    fs.rmSync(emptyDir, { recursive: true, force: true });
    fs.rmSync(fakeBin, { recursive: true, force: true });
  }
});

test('antigravityPaths emits cmd.exe-safe paths on win32 and preserves ~/ on POSIX', () => {
  const posixDefault = antigravityPaths('/home/alice', {
    isDefaultHome: true,
    nodeInPath: true,
    platform: 'linux',
    execPath: '/usr/bin/node',
  });
  assert.equal(posixDefault.command, 'node ~/.gemini/config/scripts/session-guard.mjs');

  const winDefaultNodeInPath = antigravityPaths('C:\\Users\\Alice', {
    isDefaultHome: true,
    nodeInPath: true,
    platform: 'win32',
    execPath: 'D:\\nvm\\nodejs\\node.exe',
  });
  assert.equal(
    winDefaultNodeInPath.command,
    'node "C:\\Users\\Alice\\.gemini\\config\\scripts\\session-guard.mjs"'
  );

  const winUnquotedPinnedNode = antigravityPaths('C:\\Users\\Alice', {
    isDefaultHome: true,
    nodeInPath: false,
    platform: 'win32',
    execPath: 'D:\\nvm\\nodejs\\node.exe',
  });
  assert.equal(
    winUnquotedPinnedNode.command,
    'D:\\nvm\\nodejs\\node.exe "C:\\Users\\Alice\\.gemini\\config\\scripts\\session-guard.mjs"'
  );

  const winBothQuoted = antigravityPaths('C:\\Users\\Jane Doe', {
    isDefaultHome: true,
    nodeInPath: false,
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
  });
  assert.equal(
    winBothQuoted.command,
    'call "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Jane Doe\\.gemini\\config\\scripts\\session-guard.mjs"'
  );
});

test('Windows hooks verify realpath execPath parity, raw cmd /c execution, and ~/ drift detection', () => {
  if (process.platform !== 'win32') return;
  const emptyDir = makeTempDir('ctx-win-empty-path-');
  const fakeBin = makeTempDir('ctx-win-fake-node-');
  const fakeHome = makeTempDir('ctx win home with spaces-');
  const prevCfgPath = process.env.CONTEXTUATE_CONFIG_PATH;
  process.env.CONTEXTUATE_CONFIG_PATH = path.join(fakeHome, '.contextuate', 'config.json');
  try {
    assert.equal(isNodeInNonInteractivePath({ env: { PATH: emptyDir } }), false);
    assert.equal(
      isNodeInNonInteractivePath({ env: { PATH: path.dirname(process.execPath) } }),
      true
    );
    fs.writeFileSync(path.join(fakeBin, 'node.cmd'), '@echo off\r\nexit /b 0\r\n', 'utf8');
    assert.equal(isNodeInNonInteractivePath({ env: { PATH: fakeBin } }), false);

    const hooksDir = path.join(fakeHome, '.gemini', 'config');
    const hooksJson = path.join(hooksDir, 'hooks.json');
    const scriptPath = path.join(hooksDir, 'scripts', 'session-guard.mjs');

    for (const nodeInPath of [true, false]) {
      const inst = runHooks('install', {
        harness: 'antigravity',
        homeDir: fakeHome,
        checkNodePath: () => nodeInPath,
        quiet: true,
      });
      assert.equal(inst.ok, true);
      const parsed = JSON.parse(fs.readFileSync(hooksJson, 'utf8'));
      const cmd = parsed['session-guard'].PreInvocation[0].command;
      const res = spawnSync('cmd.exe', ['/c', cmd], {
        cwd: hooksDir,
        input: '{}',
        encoding: 'utf8',
        windowsVerbatimArguments: true,
      });
      assert.equal(res.status, 0, `raw cmd /c failed for [${cmd}]: ${res.stderr}`);
      assert.equal(res.stdout.trim(), '{}');
    }

    // Explicitly verify `call "<execPath>" "<scriptPath>"` form (used when node.exe path has spaces)
    const callCmd = `call "${process.execPath}" "${scriptPath}"`;
    const callRes = spawnSync('cmd.exe', ['/c', callCmd], {
      cwd: hooksDir,
      input: '{}',
      encoding: 'utf8',
      windowsVerbatimArguments: true,
    });
    assert.equal(callRes.status, 0, `raw cmd /c failed for [${callCmd}]: ${callRes.stderr}`);
    assert.equal(callRes.stdout.trim(), '{}');

    // Legacy Windows ~/ command must fail check with a cmd.exe drift warning
    const tildeCfg = JSON.parse(fs.readFileSync(hooksJson, 'utf8'));
    tildeCfg['session-guard'].PreInvocation[0].command = 'node ~/.gemini/config/scripts/session-guard.mjs';
    fs.writeFileSync(hooksJson, JSON.stringify(tildeCfg, null, 2) + '\n', 'utf8');
    const chk = runHooks('check', {
      harness: 'antigravity',
      homeDir: fakeHome,
      checkNodePath: () => true,
      quiet: true,
    });
    assert.equal(chk.ok, false);
    assert.equal(chk.results[0].hasWindowsTilde, true);
    assert.ok(chk.results[0].warnings.some((w) => w.includes('cmd.exe')));
  } finally {
    if (prevCfgPath === undefined) {
      delete process.env.CONTEXTUATE_CONFIG_PATH;
    } else {
      process.env.CONTEXTUATE_CONFIG_PATH = prevCfgPath;
    }
    fs.rmSync(emptyDir, { recursive: true, force: true });
    fs.rmSync(fakeBin, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('link-agents preserves existing .codex/config.toml custom tables and markers across check and prune', () => {
  const tmp = makeTempDir('ctx-codex-merge-');
  try {
    writeFile(tmp, 'AGENTS.md', '# Codex Merge Test\n');
    writeFile(
      tmp,
      '.agents/agents/reviewer.md',
      '---\nname: reviewer\ndescription: Read-only reviewer.\ndisallowedTools: [Edit, Write]\n---\n\nReview only.\n'
    );
    writeFile(
      tmp,
      '.agents/agents/builder.md',
      '---\nname: builder\ndescription: Code builder.\n---\n\nBuild cleanly.\n'
    );
    writeFile(
      tmp,
      '.codex/config.toml',
      [
        '[mcp_servers.custom]',
        'command = "npx"',
        'args = ["-y", "custom-mcp"]',
        '',
        '[features]',
        'multi_agent = true',
        'custom_flag = true',
        '',
      ].join('\n')
    );

    const linked = runLinkAgents(tmp, { harnesses: ['codex'], quiet: true });
    assert.equal(linked.ok, true);

    const afterFirst = fs.readFileSync(path.join(tmp, '.codex/config.toml'), 'utf8');
    assert.match(afterFirst, /\[mcp_servers\.custom\]/);
    assert.match(afterFirst, /custom_flag = true/);
    assert.equal((afterFirst.match(/^\s*\[features\]/gm) || []).length, 1);
    assert.match(afterFirst, /# BEGIN contextuate link-agents/);
    assert.match(afterFirst, /\[agents\.builder\]/);
    assert.match(afterFirst, /\[agents\.reviewer\]/);
    assert.match(afterFirst, /# END contextuate link-agents/);

    const checkClean = runLinkAgents(tmp, { harnesses: ['codex'], check: true, quiet: true });
    assert.equal(checkClean.ok, true);
    assert.equal(checkClean.drift.length, 0);

    fs.unlinkSync(path.join(tmp, '.agents/agents/builder.md'));
    const checkDrift = runLinkAgents(tmp, { harnesses: ['codex'], check: true, quiet: true });
    assert.equal(checkDrift.ok, false);
    assert.ok(checkDrift.drift.includes('.codex/config.toml'));

    const relinked = runLinkAgents(tmp, { harnesses: ['codex'], quiet: true });
    assert.equal(relinked.ok, true);
    const afterPrune = fs.readFileSync(path.join(tmp, '.codex/config.toml'), 'utf8');
    assert.match(afterPrune, /\[mcp_servers\.custom\]/);
    assert.match(afterPrune, /custom_flag = true/);
    assert.equal(afterPrune.includes('[agents.builder]'), false);
    assert.match(afterPrune, /\[agents\.reviewer\]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('hooks reports not-implemented on explicit claude/codex install/uninstall and keeps status/mixed detect clear', () => {
  const fakeHome = makeTempDir('ctx-hooks-info-');
  try {
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });

    const claudeInst = runHooks('install', { harness: 'claude', homeDir: fakeHome, quiet: true });
    assert.equal(claudeInst.ok, false);
    assert.equal(claudeInst.results[0].notImplemented, true);
    assert.match(claudeInst.results[0].message, /not yet implemented/i);

    const codexUninst = runHooks('uninstall', { harness: 'codex', homeDir: fakeHome, quiet: true });
    assert.equal(codexUninst.ok, false);
    assert.equal(codexUninst.results[0].notImplemented, true);

    const detectOnlyInfo = runHooks('install', { homeDir: fakeHome, quiet: true });
    assert.equal(detectOnlyInfo.ok, false);

    const claudeStatus = runHooks('status', { harness: 'claude', homeDir: fakeHome, quiet: true });
    assert.equal(claudeStatus.ok, true);

    // Adding Antigravity lets detect install Antigravity while cleanly skipping Claude
    fs.mkdirSync(path.join(fakeHome, '.gemini/config'), { recursive: true });
    const mixedInstall = runHooks('install', {
      homeDir: fakeHome,
      checkNodePath: () => true,
      quiet: true,
    });
    assert.equal(mixedInstall.ok, true);
    const agyRes = mixedInstall.results.find((r) => r.harness === 'antigravity');
    const claudeRes = mixedInstall.results.find((r) => r.harness === 'claude');
    assert.equal(agyRes.ok, true);
    assert.equal(claudeRes.notImplemented, true);
    assert.equal(claudeRes.skipped, true);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('hooks --harness antigravity syncs, checks (clean + drift + missing), protects unmanaged skills, replaces symlinks, and uninstalls all 4 bundled skills via --home', () => {
  const fakeHome = makeTempDir('ctx-agy-skills-');
  const expectedSkills = [
    'ctxu8-agy-conversations',
    'ctxu8-agy-daemon',
    'gemini-forkestrator',
    'gemini-orchestrator',
  ];
  const skillsDir = path.join(fakeHome, '.gemini', 'config', 'skills');
  const cliPath = path.join(REPO_ROOT, 'cli', 'contextuate.mjs');
  const cliEnv = { ...process.env, CONTEXTUATE_NO_UPDATE_CHECK: '1' };

  try {
    // Seed a dangling symlink AND a legacy symlink pointing into the repo's bundled skills dir,
    // plus an unrelated user-owned skill directory that must never be touched.
    fs.mkdirSync(skillsDir, { recursive: true });
    const unrelatedSkillDir = path.join(skillsDir, 'custom-user-skill');
    fs.mkdirSync(unrelatedSkillDir, { recursive: true });
    fs.writeFileSync(path.join(unrelatedSkillDir, 'SKILL.md'), '# Custom User Skill\n', 'utf8');

    const danglingTarget = path.join(fakeHome, 'nonexistent-target');
    fs.symlinkSync(danglingTarget, path.join(skillsDir, 'ctxu8-agy-daemon'));
    fs.symlinkSync(
      path.join(REPO_ROOT, 'harnesses', 'antigravity', 'skills', 'gemini-orchestrator'),
      path.join(skillsDir, 'gemini-orchestrator')
    );

    // 1. Install via CLI with --home <tmpDir>
    const cliInstall = spawnSync(
      process.execPath,
      [cliPath, 'hooks', 'install', '--harness', 'antigravity', '--home', fakeHome],
      { encoding: 'utf8', env: cliEnv }
    );
    assert.equal(cliInstall.status, 0, `CLI install failed: ${cliInstall.stderr}`);
    assert.match(cliInstall.stdout, /4\/4 bundled skills/);

    // Verify all 4 bundled skills exist as real directories with matching SKILL.md and ownership marker
    for (const id of expectedSkills) {
      const dest = path.join(skillsDir, id);
      assert.equal(fs.lstatSync(dest).isDirectory(), true, `${id} should be a copied directory, not a symlink`);
      const srcContent = fs.readFileSync(
        path.join(REPO_ROOT, 'harnesses', 'antigravity', 'skills', id, 'SKILL.md'),
        'utf8'
      );
      const destContent = fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8');
      assert.equal(destContent, srcContent, `${id}/SKILL.md should match source`);
      const marker = JSON.parse(fs.readFileSync(path.join(dest, SKILL_MARKER_FILE), 'utf8'));
      assert.equal(marker.managedBy, '@esotech/contextuate');
      assert.equal(marker.skill, id);
    }

    // 2. Check clean via CLI
    const cliCheckClean = spawnSync(
      process.execPath,
      [cliPath, 'hooks', 'check', '--harness', 'antigravity', '--home', fakeHome],
      { encoding: 'utf8', env: cliEnv }
    );
    assert.equal(cliCheckClean.status, 0, `CLI check clean failed: ${cliCheckClean.stdout}\n${cliCheckClean.stderr}`);
    assert.match(cliCheckClean.stdout, /4\/4 bundled skills current/);

    // 3. Introduce SKILL.md drift in one skill and delete another -> check must fail and report both
    fs.writeFileSync(path.join(skillsDir, 'gemini-forkestrator', 'SKILL.md'), '# stale old version\n', 'utf8');
    fs.rmSync(path.join(skillsDir, 'ctxu8-agy-conversations'), { recursive: true, force: true });

    const driftedCheck = runHooks('check', {
      harness: 'antigravity',
      homeDir: fakeHome,
      checkNodePath: () => true,
      quiet: true,
    });
    assert.equal(driftedCheck.ok, false);
    assert.equal(driftedCheck.results[0].skillsOk, false);
    assert.deepEqual(driftedCheck.results[0].skills.drifted, ['gemini-forkestrator']);
    assert.deepEqual(driftedCheck.results[0].skills.missing, ['ctxu8-agy-conversations']);

    // 4. resyncInstalledAntigravityHooks heals drift when session-guard.mjs is installed
    const resynced = resyncInstalledAntigravityHooks({
      homeDir: fakeHome,
      checkNodePath: () => true,
      quiet: true,
    });
    assert.equal(resynced.ok, true);
    const healedCheck = runHooks('check', {
      harness: 'antigravity',
      homeDir: fakeHome,
      checkNodePath: () => true,
      quiet: true,
    });
    assert.equal(healedCheck.ok, true);
    assert.equal(healedCheck.results[0].skillsOk, true);

    // 5. Unmanaged same-named skill directory must not be clobbered on install or deleted on uninstall
    const unmanagedDir = path.join(skillsDir, 'gemini-orchestrator');
    fs.rmSync(unmanagedDir, { recursive: true, force: true });
    fs.mkdirSync(unmanagedDir, { recursive: true });
    fs.writeFileSync(path.join(unmanagedDir, 'SKILL.md'), '# User custom override\n', 'utf8');

    const reinstall = runHooks('install', {
      harness: 'antigravity',
      homeDir: fakeHome,
      checkNodePath: () => true,
      quiet: true,
    });
    assert.equal(reinstall.ok, true);
    assert.deepEqual(reinstall.results[0].skills.skippedUnmanaged, ['gemini-orchestrator']);
    assert.equal(
      fs.readFileSync(path.join(unmanagedDir, 'SKILL.md'), 'utf8'),
      '# User custom override\n'
    );

    // 6. Uninstall removes only Contextuate-managed skills and preserves unmanaged + unrelated user skills
    const cliUninstall = spawnSync(
      process.execPath,
      [cliPath, 'hooks', 'uninstall', '--harness', 'antigravity', '--home', fakeHome],
      { encoding: 'utf8', env: cliEnv }
    );
    assert.equal(cliUninstall.status, 0, `CLI uninstall failed: ${cliUninstall.stderr}`);
    assert.equal(fs.existsSync(path.join(skillsDir, 'ctxu8-agy-conversations')), false);
    assert.equal(fs.existsSync(path.join(skillsDir, 'ctxu8-agy-daemon')), false);
    assert.equal(fs.existsSync(path.join(skillsDir, 'gemini-forkestrator')), false);
    assert.equal(fs.existsSync(unmanagedDir), true, 'unmanaged skill must not be deleted');
    assert.equal(fs.existsSync(unrelatedSkillDir), true, 'unrelated user skill must not be deleted');

    // 7. resyncInstalledAntigravityHooks skips cleanly when session-guard.mjs is not installed
    const skippedResync = resyncInstalledAntigravityHooks({
      homeDir: fakeHome,
      checkNodePath: () => true,
      quiet: true,
    });
    assert.equal(skippedResync.skipped, true);
    assert.equal(skippedResync.reason, 'not-installed');
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
