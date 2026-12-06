import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runLinkAgents } from '../cli/link-agents.mjs';
import { runCheckBudgets } from '../cli/check-budgets.mjs';
import { runDebtSweep } from '../cli/debt-sweep.mjs';
import { runIndexRepo } from '../cli/index-repo.mjs';
import { runHooks } from '../cli/hooks.mjs';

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
    assert.equal(res.ok, false); // strict fails on unlinked TODO
    assert.equal(res.unlinkedComments.length, 1);
    assert.equal(res.linkedWorkarounds.length, 1);
    assert.equal(res.longSwitches.length, 1);
    assert.equal(res.megaFiles.length, 1);
    assert.equal(res.dupSymbols.length, 1);
    assert.equal(res.dupSymbols[0].name, 'SharedModel');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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
    assert.ok(fs.existsSync(path.join(tmp, '.git/hooks/post-checkout')));
    assert.ok(fs.existsSync(path.join(tmp, '.git/hooks/post-merge')));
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
