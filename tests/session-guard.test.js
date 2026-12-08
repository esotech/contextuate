import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  evaluate,
  invokeAgyCliFork,
  invokeForkCli,
  resolveCliSurfaceContext,
} from '../harnesses/antigravity/hooks/session-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_PATH = path.resolve(__dirname, '..', 'harnesses', 'antigravity', 'hooks', 'session-guard.mjs');

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-guard-'));
  const transcript = path.join(root, 'transcript.jsonl');
  const statePath = path.join(root, 'state.json');
  const now = 1_800_000_000;

  for (const key of Object.keys(process.env)) {
    if (key.startsWith('SESSION_GUARD_')) {
      delete process.env[key];
    }
  }

  return {
    root,
    transcript,
    statePath,
    now,
    payload({ inv = 1, userInput = 'next step', conv = 'conv-1', transcriptPath = transcript } = {}) {
      return {
        conversationId: conv,
        transcriptPath,
        invocationNum: inv,
        lastUserInput: userInput,
        modelName: 'gemini-4-medium',
      };
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function writeTranscript(filePath, { stepIdx, createdEpoch, inp, cr, subagent = false, padBytes = 0 }) {
  const iso = new Date(createdEpoch * 1000).toISOString().replace('.000Z', 'Z');
  const step0 = subagent
    ? {
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        content: 'sender=46c31333-0ed7-4bac-8b55-1b9237ad854b content=Do work',
      }
    : {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>Hello</USER_REQUEST>',
      };
  const planner = {
    step_index: stepIdx,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    created_at: iso,
    model: 'gemini-4-medium',
    input_tokens: inp,
    cache_read_tokens: cr,
  };
  let body = JSON.stringify(step0) + '\n';
  if (padBytes > 0) {
    const fillerLine = JSON.stringify({ step_index: 1, type: 'TOOL_OUTPUT', content: 'x'.repeat(1000) }) + '\n';
    body += fillerLine.repeat(Math.ceil(padBytes / fillerLine.length));
  }
  body += JSON.stringify(planner) + '\n';
  fs.writeFileSync(filePath, body, 'utf8');
}

test('warm small thread passes silently', () => {
  const fx = makeFixture();
  try {
    writeTranscript(fx.transcript, { stepIdx: 10, createdEpoch: fx.now - 120, inp: 5000, cr: 45000 });
    const res = evaluate(fx.payload(), { now: fx.now, statePath: fx.statePath });
    assert.deepEqual(res, {});
  } finally {
    fx.cleanup();
  }
});

test('stale cache 60m @ 150k hard-stops then allows 1-shot resend', () => {
  const fx = makeFixture();
  try {
    writeTranscript(fx.transcript, { stepIdx: 42, createdEpoch: fx.now - 3900, inp: 5000, cr: 160000 });
    const res1 = evaluate(fx.payload(), { now: fx.now, statePath: fx.statePath });
    assert.equal(res1.terminationBehavior, 'terminate');
    assert.match(res1.injectSteps[0].errorMessage.userMessage, /Stale prompt-cache guard/);

    // Resend on same step overrides cleanly
    const res2 = evaluate(fx.payload(), { now: fx.now + 5, statePath: fx.statePath });
    assert.deepEqual(res2, {});
  } finally {
    fx.cleanup();
  }
});

test('stale cache 120m @ 80k hard-stops', () => {
  const fx = makeFixture();
  try {
    writeTranscript(fx.transcript, { stepIdx: 20, createdEpoch: fx.now - 7500, inp: 2000, cr: 85000 });
    const res = evaluate(fx.payload(), { now: fx.now, statePath: fx.statePath });
    assert.equal(res.terminationBehavior, 'terminate');
  } finally {
    fx.cleanup();
  }
});

test('inline banner fires once at 180k with zero model tokens', () => {
  const fx = makeFixture();
  try {
    writeTranscript(fx.transcript, { stepIdx: 50, createdEpoch: fx.now - 30, inp: 4000, cr: 182000 });
    const res1 = evaluate(fx.payload(), { now: fx.now, statePath: fx.statePath });
    assert.equal(res1.terminationBehavior, undefined);
    const sm = res1.injectSteps[0].systemMessage;
    assert.equal(sm.systemMessage, '');
    assert.match(sm.metadata.user_markdown, /Context nudge/);

    // Next turn at 195k does not repeat banner
    writeTranscript(fx.transcript, { stepIdx: 52, createdEpoch: fx.now - 10, inp: 4000, cr: 191000 });
    const res2 = evaluate(fx.payload(), { now: fx.now + 20, statePath: fx.statePath });
    assert.deepEqual(res2, {});
  } finally {
    fx.cleanup();
  }
});

test('context ceiling 250k hard-stops then cools down +100k', () => {
  const fx = makeFixture();
  try {
    writeTranscript(fx.transcript, { stepIdx: 80, createdEpoch: fx.now - 20, inp: 5000, cr: 255000 });
    const res1 = evaluate(fx.payload(), { now: fx.now, statePath: fx.statePath });
    assert.equal(res1.terminationBehavior, 'terminate');
    assert.match(res1.injectSteps[0].errorMessage.userMessage, /Context ceiling guard/);

    // Resend overrides 250k band (anchored at 260k -> next checkpoint 360k)
    const res2 = evaluate(fx.payload(), { now: fx.now + 5, statePath: fx.statePath });
    assert.deepEqual(res2, {});

    // 290k stays quiet (within +100k cooldown)
    writeTranscript(fx.transcript, { stepIdx: 85, createdEpoch: fx.now + 10, inp: 5000, cr: 285000 });
    const res3 = evaluate(fx.payload(), { now: fx.now + 30, statePath: fx.statePath });
    assert.deepEqual(res3, {});

    // 365k triggers next ceiling band (260k + 100k = 360k)
    writeTranscript(fx.transcript, { stepIdx: 95, createdEpoch: fx.now + 40, inp: 5000, cr: 360000 });
    const res4 = evaluate(fx.payload(), { now: fx.now + 60, statePath: fx.statePath });
    assert.equal(res4.terminationBehavior, 'terminate');
  } finally {
    fx.cleanup();
  }
});

test('!force prefix records cooldown for subsequent normal turns', () => {
  const fx = makeFixture();
  try {
    writeTranscript(fx.transcript, { stepIdx: 90, createdEpoch: fx.now - 9000, inp: 5000, cr: 340000 });
    // First turn uses !force -> passes AND records stale ack + ceiling cooldown (345k + 100k = 445k)
    assert.deepEqual(
      evaluate(fx.payload({ userInput: '!force continue' }), { now: fx.now, statePath: fx.statePath }),
      {}
    );
    // Subsequent normal turn at 360k stays quiet (within +100k cooldown)
    writeTranscript(fx.transcript, { stepIdx: 92, createdEpoch: fx.now + 10, inp: 5000, cr: 355000 });
    assert.deepEqual(evaluate(fx.payload(), { now: fx.now + 20, statePath: fx.statePath }), {});
    // Reaching 450k triggers next ceiling checkpoint
    writeTranscript(fx.transcript, { stepIdx: 98, createdEpoch: fx.now + 30, inp: 5000, cr: 445000 });
    const res = evaluate(fx.payload(), { now: fx.now + 40, statePath: fx.statePath });
    assert.equal(res.terminationBehavior, 'terminate');
  } finally {
    fx.cleanup();
  }
});

test('/compact, /btw, and force prefixes always bypass', () => {
  const fx = makeFixture();
  try {
    writeTranscript(fx.transcript, { stepIdx: 99, createdEpoch: fx.now - 9000, inp: 10000, cr: 300000 });
    for (const msg of ['/compact', '/compact keep summary', '/btw quick check', '!force keep going', '--force run', '/continue']) {
      const res = evaluate(fx.payload({ userInput: msg }), { now: fx.now, statePath: fx.statePath });
      assert.deepEqual(res, {}, `expected bypass for ${JSON.stringify(msg)}`);
    }
  } finally {
    fx.cleanup();
  }
});

test('post-/compact shrink resets nudge and ceiling bands', () => {
  const fx = makeFixture();
  try {
    writeTranscript(fx.transcript, { stepIdx: 80, createdEpoch: fx.now - 20, inp: 5000, cr: 255000 });
    evaluate(fx.payload(), { now: fx.now, statePath: fx.statePath });
    evaluate(fx.payload(), { now: fx.now + 5, statePath: fx.statePath }); // ack 250k

    // Simulate /compact shrinking context to 30k
    writeTranscript(fx.transcript, { stepIdx: 82, createdEpoch: fx.now + 10, inp: 30000, cr: 0 });
    assert.deepEqual(evaluate(fx.payload(), { now: fx.now + 15, statePath: fx.statePath }), {});

    // Later growing back to 260k triggers ceiling again
    writeTranscript(fx.transcript, { stepIdx: 120, createdEpoch: fx.now + 100, inp: 5000, cr: 255000 });
    const res = evaluate(fx.payload(), { now: fx.now + 110, statePath: fx.statePath });
    assert.equal(res.terminationBehavior, 'terminate');
  } finally {
    fx.cleanup();
  }
});

test('skips mid-loop, subagents, and missing transcripts; reads tail of large transcripts', () => {
  const fx = makeFixture();
  try {
    writeTranscript(fx.transcript, { stepIdx: 80, createdEpoch: fx.now - 9000, inp: 10000, cr: 300000, padBytes: 120_000 });
    assert.deepEqual(evaluate(fx.payload({ inv: 2 }), { now: fx.now, statePath: fx.statePath }), {});

    // Tail read > 64 KB still detects the final PLANNER_RESPONSE
    const largeRes = evaluate(fx.payload(), { now: fx.now, statePath: fx.statePath });
    assert.equal(largeRes.terminationBehavior, 'terminate');

    const sub = path.join(fx.root, 'sub.jsonl');
    writeTranscript(sub, { stepIdx: 80, createdEpoch: fx.now - 9000, inp: 10000, cr: 300000, subagent: true });
    assert.deepEqual(
      evaluate(fx.payload({ transcriptPath: sub }), { now: fx.now, statePath: fx.statePath }),
      {}
    );

    assert.deepEqual(
      evaluate(fx.payload({ transcriptPath: path.join(fx.root, 'missing.jsonl') }), {
        now: fx.now,
        statePath: fx.statePath,
      }),
      {}
    );
  } finally {
    fx.cleanup();
  }
});

test('CLI stdin malformed JSON fails open cleanly', () => {
  const out = execFileSync(process.execPath, [HOOK_PATH], {
    input: 'not-valid-json{{{',
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(out.trim()), {});
});

test('stepped tail read detects PLANNER_RESPONSE buried > 280 KB from EOF behind large trailing entries', () => {
  const fx = makeFixture();
  try {
    writeTranscript(fx.transcript, { stepIdx: 90, createdEpoch: fx.now - 9000, inp: 10000, cr: 300000 });
    const trailingLine =
      JSON.stringify({ step_index: 91, type: 'GENERIC', content: 'y'.repeat(1000) }) + '\n';
    fs.appendFileSync(fx.transcript, trailingLine.repeat(290), 'utf8');

    const res = evaluate(fx.payload(), { now: fx.now, statePath: fx.statePath });
    assert.equal(res.terminationBehavior, 'terminate');
  } finally {
    fx.cleanup();
  }
});

test('Carbon High on Turn 1 without /gemini-orchestrator hard-stops, then allows resend or !force', () => {
  const fx = makeFixture();
  try {
    const base = {
      conversationId: 'conv-carbon-1',
      transcriptPath: path.join(fx.root, 'new-thread.jsonl'),
      modelName: 'gemini-4-carbon-high',
      lastUserInput: 'Refactor Chiron modules',
      invocationNum: 1,
    };

    const stop1 = evaluate(base, { now: fx.now, statePath: fx.statePath });
    assert.equal(stop1.terminationBehavior, 'terminate');
    assert.match(stop1.injectSteps[0].errorMessage.userMessage, /High-burn model guard/);
    assert.match(stop1.injectSteps[0].errorMessage.userMessage, /Model: inherit/);

    // 1-shot resend overrides
    assert.deepEqual(evaluate(base, { now: fx.now + 5, statePath: fx.statePath }), {});

    // Subsequent turns in the same acked conversation pass
    assert.deepEqual(evaluate(base, { now: fx.now + 10, statePath: fx.statePath }), {});

    // Fresh conversation with /gemini-orchestrator passes immediately
    assert.deepEqual(
      evaluate(
        {
          ...base,
          conversationId: 'conv-carbon-2',
          lastUserInput: '/gemini-orchestrator Refactor Chiron modules',
        },
        { now: fx.now, statePath: fx.statePath }
      ),
      {}
    );

    // Fresh conversation with !force passes immediately
    assert.deepEqual(
      evaluate(
        {
          ...base,
          conversationId: 'conv-carbon-3',
          lastUserInput: '!force Refactor Chiron modules',
        },
        { now: fx.now, statePath: fx.statePath }
      ),
      {}
    );
  } finally {
    fx.cleanup();
  }
});

test('/teamwork and /swarm without /gemini-orchestrator hard-stop with explanation and !force override', () => {
  const fx = makeFixture();
  try {
    for (const cmd of ['teamwork', 'swarm']) {
      const base = {
        conversationId: `conv-${cmd}`,
        transcriptPath: path.join(fx.root, `${cmd}.jsonl`),
        modelName: 'gemini-4-neon-high',
        lastUserInput: `/${cmd} refactor all packages`,
        invocationNum: 1,
      };
      const stop = evaluate(base, { now: fx.now, statePath: fx.statePath });
      assert.equal(stop.terminationBehavior, 'terminate');
      assert.match(stop.injectSteps[0].errorMessage.userMessage, new RegExp(`Multi-agent quota guard.*\\/${cmd}`));

      // !force overrides cleanly
      assert.deepEqual(
        evaluate(
          { ...base, conversationId: `conv-${cmd}-force`, lastUserInput: `!force /${cmd} refactor` },
          { now: fx.now, statePath: fx.statePath }
        ),
        {}
      );
    }
  } finally {
    fx.cleanup();
  }
});

test('subagents on Carbon High are never blocked by model or fan-out guards', () => {
  const fx = makeFixture();
  try {
    assert.deepEqual(
      evaluate(
        {
          conversationId: 'conv-sub-carbon',
          isSubagent: true,
          modelName: 'gemini-4-carbon-high',
          lastUserInput: '/swarm do sub work',
          invocationNum: 1,
        },
        { now: fx.now, statePath: fx.statePath }
      ),
      {}
    );
  } finally {
    fx.cleanup();
  }
});

test('PreToolUse blocks Carbon inheritance/fan-out while allowing a single bounded Carbon worker', () => {
  // Carbon parent + invoke_subagent(inherit) -> deny
  const denyInherit = evaluate({
    hookEventName: 'PreToolUse',
    modelName: 'gemini-4-carbon-high',
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Worker', Prompt: 'work' } },
  });
  assert.equal(denyInherit.decision, 'deny');
  assert.match(denyInherit.reason, /silently inherits Carbon/);

  // Carbon parent + invoke_subagent(flash) -> allow
  const allowFlash = evaluate({
    hookEventName: 'PreToolUse',
    modelName: 'gemini-4-carbon-high',
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'flash', Role: 'Seek', Prompt: 'find' } },
  });
  assert.equal(allowFlash.decision, 'allow');

  // Neon parent + explicit Carbon swarm worker -> deny
  const denyExplicitCarbon = evaluate({
    hookEventName: 'PreToolUse',
    modelName: 'gemini-4-neon-low',
    toolCall: { name: 'swarm', args: { action: 'add', name: 'arch', model: 'gemini-4-carbon-high', brief: 'plan' } },
  });
  assert.equal(denyExplicitCarbon.decision, 'deny');
  assert.match(denyExplicitCarbon.reason, /blocked for swarm workers/);

  // Neon parent + explicit Hydrogen swarm worker -> allow
  const allowHydrogenSwarm = evaluate({
    hookEventName: 'PreToolUse',
    modelName: 'gemini-4-neon-low',
    toolCall: { name: 'swarm', args: { action: 'add', name: 'ref', model: 'gemini-4-hydrogen-high', brief: 'refactor' } },
  });
  assert.equal(allowHydrogenSwarm.decision, 'allow');

  // Carbon parent + swarm add without explicit model (or "inherit") -> deny
  const denyCarbonSwarmInherit = evaluate({
    hookEventName: 'PreToolUse',
    modelName: 'gemini-4-carbon-high',
    toolCall: { name: 'swarm', args: { action: 'add', name: 'worker', brief: 'edit' } },
  });
  assert.equal(denyCarbonSwarmInherit.decision, 'deny');
  assert.match(denyCarbonSwarmInherit.reason, /silently inherit Carbon/);
});

test('PreToolUse tamper guard blocks subagents from modifying installed session-guard files while allowing main thread', () => {
  // Subagent editing installed session-guard.mjs -> deny
  const denyEdit = evaluate({
    hookEventName: 'PreToolUse',
    isSubagent: true,
    toolCall: {
      name: 'edit_file',
      args: { Path: '/home/alice/.gemini/config/scripts/session-guard.mjs' },
    },
  });
  assert.equal(denyEdit.decision, 'deny');
  assert.match(denyEdit.reason, /Tamper guard/);

  // Subagent running shell command targeting hooks.json -> deny
  const denyCmd = evaluate({
    hookEventName: 'PreToolUse',
    isSubagent: true,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'rm -f ~/.gemini/config/hooks.json' },
    },
  });
  assert.equal(denyCmd.decision, 'deny');

  // Main thread editing installed session-guard.mjs -> allow
  const allowMain = evaluate({
    hookEventName: 'PreToolUse',
    isSubagent: false,
    toolCall: {
      name: 'edit_file',
      args: { Path: '/home/alice/.gemini/config/scripts/session-guard.mjs' },
    },
  });
  assert.equal(allowMain.decision, 'allow');
});

test('config file overrides defaults and tamper guard handles Windows backslash paths', () => {
  const fx = makeFixture();
  try {
    const cfgPath = path.join(fx.root, 'session-guard.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ modelGuard: false }), 'utf8');

    // Carbon High passes when modelGuard is disabled in session-guard.json
    assert.deepEqual(
      evaluate(
        {
          conversationId: 'conv-cfg-1',
          transcriptPath: path.join(fx.root, 'new.jsonl'),
          modelName: 'gemini-4-carbon-high',
          lastUserInput: 'Refactor Chiron',
          invocationNum: 1,
        },
        { now: fx.now, statePath: fx.statePath, configPath: cfgPath }
      ),
      {}
    );

    // Windows backslash path to session-guard.json is still protected from subagents
    const denyWin = evaluate(
      {
        hookEventName: 'PreToolUse',
        isSubagent: true,
        toolCall: {
          name: 'write_file',
          args: { Path: 'C:\\Users\\alice\\.contextuate\\session-guard.json' },
        },
      },
      { configPath: cfgPath }
    );
    assert.equal(denyWin.decision, 'deny');
    assert.match(denyWin.reason, /Tamper guard/);
  } finally {
    fx.cleanup();
  }
});

test('!fork stacks blocked prompts without losing earlier ones and emits clickable handoff link', () => {
  const fx = makeFixture();
  try {
    writeTranscript(fx.transcript, { stepIdx: 40, createdEpoch: fx.now - 4000, inp: 10000, cr: 160000 });

    // First blocked message (real task)
    const base = {
      conversationId: 'conv-fork-test',
      transcriptPath: fx.transcript,
      invocationNum: 1,
    };
    const stop1 = evaluate(
      { ...base, lastUserInput: 'Fix the remaining readiness test and open the PR' },
      { now: fx.now, statePath: fx.statePath }
    );
    assert.equal(stop1.terminationBehavior, 'terminate');
    assert.match(stop1.injectSteps[0].errorMessage.userMessage, /!fork/);

    // Simulate a second blocked message on a different guard (e.g., /swarm) before !fork
    const stop2 = evaluate(
      { ...base, lastUserInput: '/swarm wait what?' },
      { now: fx.now + 2, statePath: fx.statePath }
    );
    assert.equal(stop2.terminationBehavior, 'terminate');

    // Now user replies !fork -> both stacked prompts are preserved in the handoff starter prompt
    let capturedPrompt = '';
    const forked = evaluate({ ...base, lastUserInput: '!fork' }, {
      now: fx.now + 5,
      statePath: fx.statePath,
      forkConversation: (id, prompt) => {
        capturedPrompt = prompt;
        return { ok: true, newConversationId: '11111111-2222-3333-4444-555555555555' };
      },
    });
    assert.equal(forked.terminationBehavior, 'terminate');
    assert.match(
      forked.injectSteps[0].systemMessage.metadata.user_markdown,
      /conversation:\/\/11111111-2222-3333-4444-555555555555/
    );
    assert.match(capturedPrompt, /Fix the remaining readiness test and open the PR/);
    assert.match(capturedPrompt, /\/swarm wait what\?/);
    assert.match(capturedPrompt, /conversation:\/\/conv-fork-test/);
  } finally {
    fx.cleanup();
  }
});

test('PreToolUse tamper guard blocks subagents from running contextuate config or hooks uninstall', () => {
  const denyCfg = evaluate({
    hookEventName: 'PreToolUse',
    isSubagent: true,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'ctxu8 config disable hooks.sessionGuard.settings.modelGuard' },
    },
  });
  assert.equal(denyCfg.decision, 'deny');
  assert.match(denyCfg.reason, /Tamper guard/);

  const denyUninstall = evaluate({
    hookEventName: 'PreToolUse',
    isSubagent: true,
    toolCall: {
      name: 'run_command',
      args: { CommandLine: 'contextuate hooks uninstall --harness antigravity' },
    },
  });
  assert.equal(denyUninstall.decision, 'deny');
});

test('invokeForkCli resolves ctxu8 next to execPath and prepends execDir to PATH', () => {
  if (process.platform === 'win32') return;
  const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-fork-bin-'));
  try {
    const nodeLink = path.join(tmpBin, 'node');
    fs.symlinkSync(process.execPath, nodeLink);
    const fakeCtxu8 = path.join(tmpBin, 'ctxu8');
    fs.writeFileSync(
      fakeCtxu8,
      '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ conversationId: "forked-123" }) + "\\n");\n',
      { mode: 0o755 }
    );
    const res = invokeForkCli('orig-456', 'handoff prompt', {
      execDir: tmpBin,
      envPath: '/usr/bin:/bin',
    });
    assert.deepEqual(res, { ok: true, newConversationId: 'forked-123' });
  } finally {
    fs.rmSync(tmpBin, { recursive: true, force: true });
  }
});

test('invokeForkCli passes shell:true for .cmd on win32 and prepends execDir to PATH', () => {
  const calls = [];
  const res = invokeForkCli('orig-789', 'handoff', {
    platform: 'win32',
    execDir: '/fake/node/bin',
    envPath: '/usr/bin',
    execFile: (bin, args, opts) => {
      calls.push({ bin, args, opts });
      return JSON.stringify({ id: 'win-fork-1' });
    },
  });
  assert.deepEqual(res, { ok: true, newConversationId: 'win-fork-1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, path.join('/fake/node/bin', 'ctxu8.cmd'));
  assert.equal(calls[0].opts.shell, true);
  assert.ok(calls[0].opts.env.PATH.startsWith('/fake/node/bin' + path.delimiter));
});

test('resolveCliSurfaceContext reads project_id and workspace cwd for antigravity-cli only', () => {
  const desktopCtx = resolveCliSurfaceContext('/home/alice/.gemini/antigravity/brain/c1/.system_generated/logs/transcript_full.jsonl', 'c1');
  assert.equal(desktopCtx, null);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-cli-surface-'));
  try {
    const cliDir = path.join(root, '.gemini', 'antigravity-cli');
    fs.mkdirSync(cliDir, { recursive: true });
    const dbPath = path.join(cliDir, 'conversation_summaries.db');
    const wsPath = path.join(root, 'workspace');
    fs.mkdirSync(wsPath, { recursive: true });
    const wsUri = pathToFileURL(wsPath).href;

    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, project_id TEXT, workspace_uris TEXT)');
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(
      'conv-cli-1',
      'proj-uuid-123',
      JSON.stringify([wsUri])
    );
    db.close();

    const transcript = path.join(cliDir, 'brain', 'conv-cli-1', '.system_generated', 'logs', 'transcript_full.jsonl');
    const ctx = resolveCliSurfaceContext(transcript, 'conv-cli-1');
    assert.equal(ctx.projectId, 'proj-uuid-123');
    assert.equal(ctx.cwd, wsPath);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('!fork uses agy CLI fork at 0 tokens on antigravity-cli when LS env vars are absent', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-agy-fork-'));
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  try {
    const cliDir = path.join(root, '.gemini', 'antigravity-cli');
    const logDir = path.join(cliDir, 'brain', 'conv-agy-1', '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const transcript = path.join(logDir, 'transcript_full.jsonl');
    const statePath = path.join(root, 'state.json');
    const now = 1_800_000_000;
    writeTranscript(transcript, { stepIdx: 40, createdEpoch: now - 4000, inp: 10000, cr: 160000 });

    const base = {
      conversationId: 'conv-agy-1',
      transcriptPath: transcript,
      invocationNum: 1,
    };
    const stop1 = evaluate(
      { ...base, lastUserInput: 'Verify npm publish status' },
      { now, statePath }
    );
    assert.equal(stop1.terminationBehavior, 'terminate');

    let captured = null;
    const res = evaluate(
      { ...base, lastUserInput: '!fork' },
      {
        now: now + 5,
        statePath,
        agyFork: (params) => {
          captured = params;
          return { ok: true, newConversationId: 'agy-fresh-999' };
        },
      }
    );
    assert.equal(res.terminationBehavior, 'terminate');
    assert.match(res.injectSteps[0].systemMessage.metadata.user_markdown, /conversation:\/\/agy-fresh-999/);
    assert.match(res.injectSteps[0].systemMessage.metadata.user_markdown, /0 tokens spent here/);
    assert.match(captured.prompt, /Verify npm publish status/);
    assert.match(captured.prompt, /conversation:\/\/conv-agy-1/);
  } finally {
    if (prevAddr !== undefined) process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevCsrf !== undefined) process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('invokeAgyCliFork reads init conversation_id from stream-json stdout', () => {
  if (process.platform === 'win32') return;
  const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-fake-agy-'));
  try {
    const fakeAgy = path.join(tmpBin, 'agy');
    fs.writeFileSync(
      fakeAgy,
      `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ event: "init", conversation_id: "stream-id-777" }) + "\\n");\n`,
      { mode: 0o755 }
    );
    const res = invokeAgyCliFork({
      prompt: 'handoff prompt',
      projectId: 'proj-1',
      options: { agyBins: [fakeAgy], timeoutMs: 3000 },
    });
    assert.deepEqual(res, { ok: true, newConversationId: 'stream-id-777' });
  } finally {
    fs.rmSync(tmpBin, { recursive: true, force: true });
  }
});
