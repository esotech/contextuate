import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { evaluate } from '../harnesses/antigravity/hooks/session-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_PATH = path.resolve(__dirname, '..', 'harnesses', 'antigravity', 'hooks', 'session-guard.mjs');

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-guard-'));
  const transcript = path.join(root, 'transcript.jsonl');
  const statePath = path.join(root, 'state.json');
  const configPath = path.join(root, 'missing-config.json');
  const now = 1_800_000_000;
  const prevContextuateCfg = process.env.CONTEXTUATE_CONFIG_PATH;

  process.env.CONTEXTUATE_CONFIG_PATH = configPath;

  return {
    root,
    transcript,
    statePath,
    configPath,
    now,
    writeConfig(settings = {}) {
      fs.writeFileSync(
        configPath,
        JSON.stringify({ hooks: { sessionGuard: { enabled: true, settings } } }, null, 2),
        'utf8'
      );
    },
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
      if (prevContextuateCfg === undefined) {
        delete process.env.CONTEXTUATE_CONFIG_PATH;
      } else {
        process.env.CONTEXTUATE_CONFIG_PATH = prevContextuateCfg;
      }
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

test('stale cache 60m @ 150k defaults to non-blocking nudge and hard-stops in opt-in block mode', () => {
  const fx = makeFixture();
  try {
    writeTranscript(fx.transcript, { stepIdx: 42, createdEpoch: fx.now - 3900, inp: 5000, cr: 160000 });
    // Default mode: non-blocking inline banner once per step
    const nudge1 = evaluate(fx.payload(), { now: fx.now, statePath: fx.statePath });
    assert.equal(nudge1.terminationBehavior, undefined);
    assert.equal(nudge1.injectSteps[0].systemMessage.systemMessage, '');
    assert.match(nudge1.injectSteps[0].systemMessage.metadata.user_markdown, /Stale prompt-cache nudge/);

    // Same step stays quiet after nudge
    assert.deepEqual(evaluate(fx.payload(), { now: fx.now + 5, statePath: fx.statePath }), {});

    // Opt-in block mode: hard-stops then allows 1-shot resend
    fx.writeConfig({ staleCacheMode: 'block' });
    const res1 = evaluate(fx.payload({ conv: 'conv-stale-block' }), { now: fx.now, statePath: fx.statePath });
    assert.equal(res1.terminationBehavior, 'terminate');
    assert.match(res1.injectSteps[0].errorMessage.userMessage, /Stale prompt-cache guard/);
    assert.match(res1.injectSteps[0].errorMessage.userMessage, /\n\n!fork conv-sta$/);

    // Resend on same step overrides cleanly
    const res2 = evaluate(fx.payload({ conv: 'conv-stale-block' }), { now: fx.now + 5, statePath: fx.statePath });
    assert.deepEqual(res2, {});
  } finally {
    fx.cleanup();
  }
});

test('stale cache 120m @ 80k nudges by default and hard-stops in block mode', () => {
  const fx = makeFixture();
  try {
    writeTranscript(fx.transcript, { stepIdx: 20, createdEpoch: fx.now - 7500, inp: 2000, cr: 85000 });
    const nudge = evaluate(fx.payload(), { now: fx.now, statePath: fx.statePath });
    assert.equal(nudge.terminationBehavior, undefined);
    assert.match(nudge.injectSteps[0].systemMessage.metadata.user_markdown, /Stale prompt-cache nudge/);

    fx.writeConfig({ staleCacheMode: 'block' });
    const res = evaluate(fx.payload({ conv: 'conv-stale2-block' }), { now: fx.now, statePath: fx.statePath });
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

test('context ceiling 250k nudges by default and hard-stops in opt-in block mode with +100k cooldown', () => {
  const fx = makeFixture();
  try {
    writeTranscript(fx.transcript, { stepIdx: 80, createdEpoch: fx.now - 20, inp: 5000, cr: 255000 });
    const nudge1 = evaluate(fx.payload({ conv: 'conv-ceil-nudge' }), { now: fx.now, statePath: fx.statePath });
    assert.equal(nudge1.terminationBehavior, undefined);
    assert.match(nudge1.injectSteps[0].systemMessage.metadata.user_markdown, /Context ceiling nudge/);

    // 290k stays quiet (within +100k cooldown)
    writeTranscript(fx.transcript, { stepIdx: 85, createdEpoch: fx.now + 10, inp: 5000, cr: 285000 });
    assert.deepEqual(
      evaluate(fx.payload({ conv: 'conv-ceil-nudge' }), { now: fx.now + 30, statePath: fx.statePath }),
      {}
    );

    // 365k triggers next non-blocking nudge band
    writeTranscript(fx.transcript, { stepIdx: 95, createdEpoch: fx.now + 40, inp: 5000, cr: 360000 });
    const nudge2 = evaluate(fx.payload({ conv: 'conv-ceil-nudge' }), { now: fx.now + 60, statePath: fx.statePath });
    assert.equal(nudge2.terminationBehavior, undefined);
    assert.match(nudge2.injectSteps[0].systemMessage.metadata.user_markdown, /Context ceiling nudge/);

    // Opt-in block mode
    fx.writeConfig({ contextCeilingMode: 'block' });
    writeTranscript(fx.transcript, { stepIdx: 80, createdEpoch: fx.now - 20, inp: 5000, cr: 255000 });
    const res1 = evaluate(fx.payload(), { now: fx.now, statePath: fx.statePath });
    assert.equal(res1.terminationBehavior, 'terminate');
    assert.match(res1.injectSteps[0].errorMessage.userMessage, /Context ceiling guard/);
    assert.match(res1.injectSteps[0].errorMessage.userMessage, /\n\n!fork conv-1$/);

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
    fx.writeConfig({ contextCeilingMode: 'block' });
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
    fx.writeConfig({ contextCeilingMode: 'block' });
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
    fx.writeConfig({ staleCacheMode: 'block' });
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
    fx.writeConfig({ staleCacheMode: 'block' });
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
  const fx = makeFixture();
  try {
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

    // Neon parent + explicit Helium swarm workers (high and xhigh) -> allow
    const allowHeliumSwarm = evaluate({
      hookEventName: 'PreToolUse',
      modelName: 'gemini-4-neon-low',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'ref', model: 'gemini-helium-high', brief: 'refactor' } },
    });
    assert.equal(allowHeliumSwarm.decision, 'allow');

    const allowHeliumXHighSwarm = evaluate({
      hookEventName: 'PreToolUse',
      modelName: 'gemini-4-neon-low',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'sweep', model: 'gemini-helium-xhigh', brief: 'audit' } },
    });
    assert.equal(allowHeliumXHighSwarm.decision, 'allow');

    // Carbon parent + swarm add without explicit model (or "inherit") -> deny
    const denyCarbonSwarmInherit = evaluate({
      hookEventName: 'PreToolUse',
      modelName: 'gemini-4-carbon-high',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker', brief: 'edit' } },
    });
    assert.equal(denyCarbonSwarmInherit.decision, 'deny');
    assert.match(denyCarbonSwarmInherit.reason, /silently inherit Carbon/);
    assert.match(denyCarbonSwarmInherit.reason, /gemini-helium-high/);

    // PreInvocation /swarm guard on gemini-helium-xhigh must NOT label Helium as high-burn tier
    const heliumFanout = evaluate(
      {
        conversationId: 'conv-helium-xhigh-fanout',
        invocationNum: 1,
        modelName: 'gemini-helium-xhigh',
        lastUserInput: '/swarm sweep tests',
      },
      { statePath: fx.statePath, now: fx.now },
    );
    assert.equal(heliumFanout.terminationBehavior, 'terminate');
    assert.doesNotMatch(heliumFanout.injectSteps[0].errorMessage.userMessage, /high-burn tier!/);
    assert.match(heliumFanout.injectSteps[0].errorMessage.userMessage, /gemini-helium-high/);

    // PreToolUse treats gemini-pro-orchestrator (Carbon) as Carbon while allowing gemini-pro-orchestrator-neon
    const denyOrchCarbonInherit = evaluate({
      hookEventName: 'PreToolUse',
      modelName: 'gemini-pro-orchestrator',
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Worker', Prompt: 'work' } },
    });
    assert.equal(denyOrchCarbonInherit.decision, 'deny');
    assert.match(denyOrchCarbonInherit.reason, /silently inherits Carbon/);

    const allowOrchNeonInherit = evaluate({
      hookEventName: 'PreToolUse',
      modelName: 'gemini-pro-orchestrator-neon',
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Worker', Prompt: 'work' } },
    });
    assert.equal(allowOrchNeonInherit.decision, 'allow');
  } finally {
    fx.cleanup();
  }
});

test('PreToolUse tamper guard blocks subagents from modifying installed session-guard files while allowing main thread', () => {
  const fx = makeFixture();
  try {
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
  } finally {
    fx.cleanup();
  }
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

test('reverse !fork <id> stacks blocked prompts and attachments, ends message with !fork <id>, and injects handoff systemMessage in a new thread', () => {
  const fx = makeFixture();
  try {
    fx.writeConfig({ staleCacheMode: 'block' });
    writeTranscript(fx.transcript, { stepIdx: 40, createdEpoch: fx.now - 4000, inp: 10000, cr: 160000 });

    const sourceId = 'a1b2c3d4-1111-2222-3333-444455556666';
    const base = {
      conversationId: sourceId,
      transcriptPath: fx.transcript,
      invocationNum: 1,
    };
    const stop1 = evaluate(
      {
        ...base,
        lastUserInput: 'Fix the remaining readiness test and open the PR',
        attachments: [{ path: '/tmp/screenshot.png', mimeType: 'image/png' }],
      },
      { now: fx.now, statePath: fx.statePath }
    );
    assert.equal(stop1.terminationBehavior, 'terminate');
    assert.match(stop1.injectSteps[0].errorMessage.userMessage, /\n\n!fork a1b2c3d4$/);

    // Simulate a second blocked message on a different guard (/swarm)
    const stop2 = evaluate(
      { ...base, lastUserInput: '/swarm wait what?' },
      { now: fx.now + 2, statePath: fx.statePath }
    );
    assert.equal(stop2.terminationBehavior, 'terminate');
    assert.match(stop2.injectSteps[0].errorMessage.userMessage, /\n\n!fork a1b2c3d4$/);

    // Pasting !fork a1b2c3d4 in the SAME thread refuses cleanly at 0 tokens
    const sameThread = evaluate(
      { ...base, lastUserInput: '!fork a1b2c3d4' },
      { now: fx.now + 3, statePath: fx.statePath }
    );
    assert.equal(sameThread.terminationBehavior, 'terminate');
    assert.match(sameThread.injectSteps[0].errorMessage.userMessage, /already conversation a1b2c3d4/);

    // Pasting !fork a1b2c3d4 in a NEW thread injects handoff systemMessage and lets Turn 1 run
    const resumed = evaluate(
      {
        conversationId: 'ffffffff-0000-1111-2222-333344445555',
        lastUserInput: '!fork a1b2c3d4 focus on PR #34',
        invocationNum: 1,
      },
      { now: fx.now + 5, statePath: fx.statePath }
    );
    assert.equal(resumed.terminationBehavior, undefined);
    assert.equal(resumed.injectSteps.length, 1);
    assert.equal(resumed.injectSteps[0].systemMessage.metadata, undefined);
    const sysMsg = resumed.injectSteps[0].systemMessage.systemMessage;
    assert.match(sysMsg, /\[a1b2c3d4\]\(conversation:\/\/a1b2c3d4-1111-2222-3333-444455556666\)/);
    assert.match(sysMsg, /Fix the remaining readiness test and open the PR/);
    assert.match(sysMsg, /### Blocked Attachments/);
    assert.match(sysMsg, /\/tmp\/screenshot\.png \(image\/png\)/);
    assert.match(sysMsg, /\/swarm wait what\?/);
    assert.match(sysMsg, /focus on PR #34/);
    assert.ok(sysMsg.includes(fx.transcript));

    // Subsequent mid-turn tool-loop step (invocationNum > 1) in the same forked thread does NOT re-inject
    const midLoop = evaluate(
      {
        conversationId: 'ffffffff-0000-1111-2222-333344445555',
        lastUserInput: '!fork a1b2c3d4 focus on PR #34',
        invocationNum: 2,
      },
      { now: fx.now + 6, statePath: fx.statePath }
    );
    assert.deepEqual(midLoop, {});

    // Queued !fork <id> arriving at invocationNum > 1 in a fresh thread still injects ONCE
    const queuedFork = evaluate(
      {
        conversationId: 'eeeeeeee-0000-1111-2222-333344445555',
        lastUserInput: '!fork a1b2c3d4',
        invocationNum: 2,
      },
      { now: fx.now + 7, statePath: fx.statePath }
    );
    assert.equal(queuedFork.injectSteps.length, 1);
    assert.match(queuedFork.injectSteps[0].systemMessage.systemMessage, /\[a1b2c3d4\]/);

    // Next tool-loop step after queued !fork does NOT re-inject
    const queuedForkNext = evaluate(
      {
        conversationId: 'eeeeeeee-0000-1111-2222-333344445555',
        lastUserInput: '!fork a1b2c3d4',
        invocationNum: 3,
      },
      { now: fx.now + 8, statePath: fx.statePath }
    );
    assert.deepEqual(queuedForkNext, {});
  } finally {
    fx.cleanup();
  }
});

test('setting stale-cache thresholds to 0 disables them cleanly instead of triggering every turn', () => {
  const fx = makeFixture();
  try {
    const cfgPath = path.join(fx.root, 'config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        hooks: {
          sessionGuard: {
            enabled: true,
            settings: {
              staleCacheMode: 'block',
              staleCacheLargeThreadIdleMinutes: 0,
              staleCacheLargeThreadMinTokens: 0,
              staleCacheMediumThreadIdleMinutes: 0,
              staleCacheMediumThreadMinTokens: 0,
              contextCeilingTokens: 0,
              contextNudgeTokens: 0,
            },
          },
        },
      }),
      'utf8'
    );
    writeTranscript(fx.transcript, { stepIdx: 10, createdEpoch: fx.now - 10, inp: 1000, cr: 1000 });
    assert.deepEqual(
      evaluate(fx.payload(), { now: fx.now, statePath: fx.statePath, configPath: cfgPath }),
      {}
    );
  } finally {
    fx.cleanup();
  }
});

test('bare !fork registers current thread and prints standalone !fork <shortId> line', () => {
  const fx = makeFixture();
  try {
    const convId = 'deadbeef-1234-5678-9abc-def012345678';
    const res = evaluate(
      {
        conversationId: convId,
        transcriptPath: fx.transcript,
        lastUserInput: '!fork',
        invocationNum: 1,
      },
      { now: fx.now, statePath: fx.statePath }
    );
    assert.equal(res.terminationBehavior, 'terminate');
    assert.match(res.injectSteps[0].errorMessage.userMessage, /\n\n!fork deadbeef$/);

    // Unknown ID reports a clear message
    const missing = evaluate(
      {
        conversationId: 'other-conv-id',
        lastUserInput: '!fork 99999999',
        invocationNum: 1,
      },
      { now: fx.now + 1, statePath: fx.statePath }
    );
    assert.equal(missing.terminationBehavior, 'terminate');
    assert.match(missing.injectSteps[0].errorMessage.userMessage, /No saved handoff state found/);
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

test('gemini-orchestrator set at start of thread persists across subsequent discussion turns and model switches', () => {
  const fx = makeFixture();
  try {
    // Case 1: Start on Carbon Medium with /gemini-orchestrator -> Turn 2+ discussion & Carbon High switch pass
    const carbonConv = 'conv-orch-carbon';
    const carbonTranscript = path.join(fx.root, 'orch-carbon.jsonl');
    assert.deepEqual(
      evaluate(
        {
          conversationId: carbonConv,
          transcriptPath: carbonTranscript,
          modelName: 'gemini-4-carbon-medium',
          lastUserInput: '/gemini-orchestrator Design Vox and Sonus sound packs',
          invocationNum: 1,
        },
        { now: fx.now, statePath: fx.statePath }
      ),
      {}
    );

    writeTranscript(carbonTranscript, { stepIdx: 15, createdEpoch: fx.now + 10, inp: 4000, cr: 20000 });
    assert.deepEqual(
      evaluate(
        {
          conversationId: carbonConv,
          transcriptPath: carbonTranscript,
          modelName: 'gemini-4-carbon-medium',
          lastUserInput: 'I think opt-in toggles per theme in Brand Studio make total sense.',
          invocationNum: 1,
        },
        { now: fx.now + 20, statePath: fx.statePath }
      ),
      {}
    );

    // Stepping up to Carbon High or running /swarm in the same orchestrator thread also passes
    assert.deepEqual(
      evaluate(
        {
          conversationId: carbonConv,
          transcriptPath: carbonTranscript,
          modelName: 'gemini-4-carbon-high',
          lastUserInput: 'What about tenant-level overrides?',
          invocationNum: 1,
        },
        { now: fx.now + 30, statePath: fx.statePath }
      ),
      {}
    );
    assert.deepEqual(
      evaluate(
        {
          conversationId: carbonConv,
          transcriptPath: carbonTranscript,
          modelName: 'gemini-4-carbon-medium',
          lastUserInput: '/swarm audit the three packages with hydrogen workers',
          invocationNum: 1,
        },
        { now: fx.now + 40, statePath: fx.statePath }
      ),
      {}
    );

    // Case 2: Start on Neon Medium with backticked `gemini-orchestrator`, then switch to Carbon Medium for discussion
    const neonConv = 'conv-orch-neon-to-carbon';
    const neonTranscript = path.join(fx.root, 'orch-neon.jsonl');
    assert.deepEqual(
      evaluate(
        {
          conversationId: neonConv,
          transcriptPath: neonTranscript,
          modelName: 'gemini-4-neon-medium',
          lastUserInput: '- **Orchestration Skill:** Yes — invoke `gemini-orchestrator` for sidebar redesign',
          invocationNum: 1,
        },
        { now: fx.now, statePath: fx.statePath }
      ),
      {}
    );

    writeTranscript(neonTranscript, { stepIdx: 56, createdEpoch: fx.now + 60, inp: 5000, cr: 45000 });
    assert.deepEqual(
      evaluate(
        {
          conversationId: neonConv,
          transcriptPath: neonTranscript,
          modelName: 'gemini-4-carbon-medium',
          lastUserInput: 'Two small pointers on the left menu descriptors and dropping legacy catalog.',
          invocationNum: 1,
        },
        { now: fx.now + 75, statePath: fx.statePath }
      ),
      {}
    );
  } finally {
    fx.cleanup();
  }
});

test('backfills orchestrator state from prior USER_INPUT in existing transcripts without false positives on tool output, paths, or negations', () => {
  const fx = makeFixture();
  try {
    // 1. Existing thread (no prior state entry) with /gemini-orchestrator in step 0 USER_INPUT -> backfills & passes
    const existingTranscript = path.join(fx.root, 'existing-orch.jsonl');
    const iso = new Date(fx.now * 1000).toISOString().replace('.000Z', 'Z');
    fs.writeFileSync(
      existingTranscript,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content:
            '<USER_REQUEST>\nCouple of tasks here.\n</USER_REQUEST>\n' +
            '<SKILL>The user requested you read and use the "gemini-orchestrator" skill. ' +
            'The path to the skill file is: /home/alice/.gemini/config/skills/gemini-orchestrator/SKILL.md</SKILL>',
        }),
        JSON.stringify({
          step_index: 12,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: iso,
          model: 'gemini-4-neon-medium',
          input_tokens: 4000,
          cache_read_tokens: 25000,
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    assert.deepEqual(
      evaluate(
        {
          conversationId: 'conv-backfill-ok',
          transcriptPath: existingTranscript,
          modelName: 'gemini-4-carbon-medium',
          lastUserInput: 'Let us discuss the RBAC migration tradeoffs.',
          invocationNum: 1,
        },
        { now: fx.now + 30, statePath: fx.statePath }
      ),
      {}
    );
    const savedState = JSON.parse(fs.readFileSync(fx.statePath, 'utf8'));
    assert.equal(savedState['conv-backfill-ok'].orchestrator_active, true);

    // 2. Forking an orchestrator thread carries orchestrator_active and handoff note to the new thread
    const forkPrep = evaluate(
      {
        conversationId: 'conv-backfill-ok',
        transcriptPath: existingTranscript,
        modelName: 'gemini-4-carbon-medium',
        lastUserInput: '!fork',
        invocationNum: 1,
      },
      { now: fx.now + 35, statePath: fx.statePath }
    );
    assert.equal(forkPrep.terminationBehavior, 'terminate');

    const forkedConv = 'conv-forked-orch';
    const forkResume = evaluate(
      {
        conversationId: forkedConv,
        modelName: 'gemini-4-carbon-high',
        lastUserInput: '!fork conv-bac continue discussion',
        invocationNum: 1,
      },
      { now: fx.now + 40, statePath: fx.statePath }
    );
    assert.equal(forkResume.terminationBehavior, undefined);
    assert.match(forkResume.injectSteps[0].systemMessage.systemMessage, /gemini-orchestrator/);

    // Turn 2 in the forked thread on Carbon High passes without re-triggering model guard
    assert.deepEqual(
      evaluate(
        {
          conversationId: forkedConv,
          modelName: 'gemini-4-carbon-high',
          lastUserInput: 'Follow-up architectural question without slash command',
          invocationNum: 1,
        },
        { now: fx.now + 50, statePath: fx.statePath }
      ),
      {}
    );

    // 3. Transcript containing gemini-orchestrator ONLY in TOOL_OUTPUT, file paths, or negated USER_INPUT still blocks
    const nonOrchTranscript = path.join(fx.root, 'non-orch.jsonl');
    fs.writeFileSync(
      nonOrchTranscript,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content:
            'Inspect https://example.com/uploads/gemini-orchestrator/SKILL.md — ' +
            'Orchestration skill: No, do not invoke `gemini-orchestrator` here.',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'GENERIC',
          content: '/gemini-orchestrator output inside tool grep result',
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: iso,
          model: 'gemini-4-neon-medium',
          input_tokens: 3000,
          cache_read_tokens: 10000,
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const shouldBlock = evaluate(
      {
        conversationId: 'conv-false-pos-check',
        transcriptPath: nonOrchTranscript,
        modelName: 'gemini-4-carbon-high',
        lastUserInput: 'Why did I see High-burn model guard (without /gemini-orchestrator)?',
        invocationNum: 1,
      },
      { now: fx.now + 60, statePath: fx.statePath }
    );
    assert.equal(shouldBlock.terminationBehavior, 'terminate');
    assert.match(shouldBlock.injectSteps[0].errorMessage.userMessage, /High-burn model guard/);
  } finally {
    fx.cleanup();
  }
});

test('non-blocking stale-cache and context-ceiling nudges save transcript_path without polluting blocked_reason', () => {
  const fx = makeFixture();
  try {
    const staleConv = '11112222-0000-0000-0000-000000000001';
    writeTranscript(fx.transcript, { stepIdx: 42, createdEpoch: fx.now - 3900, inp: 5000, cr: 160000 });
    const staleNudge = evaluate(fx.payload({ conv: staleConv }), { now: fx.now, statePath: fx.statePath });
    assert.equal(staleNudge.terminationBehavior, undefined);
    assert.match(staleNudge.injectSteps[0].systemMessage.metadata.user_markdown, /Stale prompt-cache nudge/);

    let savedState = JSON.parse(fs.readFileSync(fx.statePath, 'utf8'));
    assert.equal(savedState[staleConv].transcript_path, fx.transcript);
    assert.equal(savedState[staleConv].blocked_reason, undefined);

    // Immediate !fork <shortId> in a fresh thread resolves the transcript cleanly without a stale nudge reason
    const immediateFork = evaluate(
      {
        conversationId: '22223333-0000-0000-0000-000000000002',
        lastUserInput: '!fork 11112222',
        invocationNum: 1,
      },
      { now: fx.now + 5, statePath: fx.statePath }
    );
    const immediateMsg = immediateFork.injectSteps[0].systemMessage.systemMessage;
    assert.ok(immediateMsg.includes(fx.transcript));
    assert.doesNotMatch(immediateMsg, /- \*\*Reason:\*\*/);

    // Next turn crosses context ceiling in default nudge mode -> still no blocked_reason
    writeTranscript(fx.transcript, { stepIdx: 80, createdEpoch: fx.now + 10, inp: 5000, cr: 255000 });
    const ceilNudge = evaluate(fx.payload({ conv: staleConv }), { now: fx.now + 20, statePath: fx.statePath });
    assert.equal(ceilNudge.terminationBehavior, undefined);
    assert.match(ceilNudge.injectSteps[0].systemMessage.metadata.user_markdown, /Context ceiling nudge/);

    savedState = JSON.parse(fs.readFileSync(fx.statePath, 'utf8'));
    assert.equal(savedState[staleConv].transcript_path, fx.transcript);
    assert.equal(savedState[staleConv].blocked_reason, undefined);

    // Bare !fork on a subsequent turn records Manual handoff via !fork (not the earlier nudge text)
    const manualFork = evaluate(
      fx.payload({ conv: staleConv, userInput: '!fork' }),
      { now: fx.now + 30, statePath: fx.statePath }
    );
    assert.equal(manualFork.terminationBehavior, 'terminate');
    savedState = JSON.parse(fs.readFileSync(fx.statePath, 'utf8'));
    assert.equal(savedState[staleConv].blocked_reason, 'Manual handoff via !fork');

    const resumed = evaluate(
      {
        conversationId: '33334444-0000-0000-0000-000000000003',
        lastUserInput: '!fork 11112222',
        invocationNum: 1,
      },
      { now: fx.now + 35, statePath: fx.statePath }
    );
    const resumedMsg = resumed.injectSteps[0].systemMessage.systemMessage;
    assert.match(resumedMsg, /- \*\*Reason:\*\* Manual handoff via !fork/);
    assert.doesNotMatch(resumedMsg, /Stale prompt-cache|Context ceiling/);
  } finally {
    fx.cleanup();
  }
});

test('!fork Turn-1 systemMessage includes stamp --to-current housekeeping by default, honors --archive, and skips when off', () => {
  const fx = makeFixture();
  try {
    writeTranscript(fx.transcript, { stepIdx: 10, createdEpoch: fx.now - 60, inp: 2000, cr: 5000 });
    const srcId = '55556666-0000-4000-8000-000000000001';
    evaluate(fx.payload({ conv: srcId, userInput: '!fork' }), { now: fx.now, statePath: fx.statePath });

    // 1. Default config (forkStampSourceDate: "range", forkArchiveSource: false)
    const defRes = evaluate(
      { conversationId: '66667777-0000-4000-8000-000000000002', lastUserInput: '!fork 55556666', invocationNum: 1 },
      { now: fx.now + 2, statePath: fx.statePath, platform: 'linux' }
    );
    const defMsg = defRes.injectSteps[0].systemMessage.systemMessage;
    assert.match(defMsg, /~\/\.contextuate\/bin\/ctxu8 agy conversation stamp 55556666-0000-4000-8000-000000000001 --mode range --to-current`/);
    assert.match(defMsg, /very first tool call/i);

    // 2. forkStampSourceDate: "last" + forkArchiveSource: true + win32 shim path
    fx.writeConfig({ forkStampSourceDate: 'last', forkArchiveSource: true });
    const winRes = evaluate(
      { conversationId: '66667777-0000-4000-8000-000000000003', lastUserInput: '!fork 55556666', invocationNum: 1 },
      { now: fx.now + 3, statePath: fx.statePath, platform: 'win32' }
    );
    const winMsg = winRes.injectSteps[0].systemMessage.systemMessage;
    assert.ok(winMsg.includes('%USERPROFILE%\\.contextuate\\bin\\ctxu8.cmd agy conversation stamp 55556666-0000-4000-8000-000000000001 --mode last --to-current --archive'));

    // 3. forkStampSourceDate: "off" omits housekeeping instruction completely
    fx.writeConfig({ forkStampSourceDate: 'off', forkArchiveSource: true });
    const offRes = evaluate(
      { conversationId: '66667777-0000-4000-8000-000000000004', lastUserInput: '!fork 55556666', invocationNum: 1 },
      { now: fx.now + 4, statePath: fx.statePath, platform: 'linux' }
    );
    const offMsg = offRes.injectSteps[0].systemMessage.systemMessage;
    assert.doesNotMatch(offMsg, /agy conversation stamp/);
  } finally {
    fx.cleanup();
  }
});

test('PreToolUse emptySessionGuard blocks spawning blank conversations without a prompt', () => {
  const fx = makeFixture();
  try {
    const runPreTool = (cmd) =>
      evaluate(
        {
          hookEventName: 'PreToolUse',
          conversationId: '77778888-0000-4000-8000-000000000001',
          toolCall: { name: 'run_command', args: { CommandLine: cmd } },
        },
        { configPath: fx.configPath, statePath: fx.statePath }
      );

    // 1. ctxu8 agy conversation create without --prompt / --prompt-file is denied
    const blankCli = runPreTool('~/.contextuate/bin/ctxu8 agy conversation create --title "Empty Thread"');
    assert.equal(blankCli.decision, 'deny');
    assert.match(blankCli.reason, /Empty session guard/i);

    // 2. Empty --prompt "" is also denied
    const emptyPromptFlag = runPreTool('ctxu8 agy conversation create --title "Empty" --prompt ""');
    assert.equal(emptyPromptFlag.decision, 'deny');

    // 3. --prompt with non-empty text, --prompt-file, --allow-empty, and --help are allowed
    assert.equal(
      runPreTool('~/.contextuate/bin/ctxu8 agy conversation create --title "Real" --prompt "Do the audit"').decision,
      'allow'
    );
    assert.equal(
      runPreTool('ctxu8 agy conversation create --title "FromFile" --prompt-file /tmp/prompt.md').decision,
      'allow'
    );
    assert.equal(
      runPreTool('ctxu8 agy conversation create --title "Intentional" --allow-empty').decision,
      'allow'
    );
    assert.equal(runPreTool('ctxu8 agy conversation create --help').decision, 'allow');

    // 4. Raw curl CreateConversation with inline JSON omitting "prompt" is denied; with "prompt" allowed
    const blankCurl = runPreTool(
      `curl -sS -X POST "http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/CreateConversation" -d '{"title":"Blank"}'`
    );
    assert.equal(blankCurl.decision, 'deny');
    assert.match(blankCurl.reason, /CreateConversation/i);

    const populatedCurl = runPreTool(
      `curl -sS -X POST "http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/CreateConversation" -d '{"title":"OK","prompt":[{"text":"Hi"}]}'`
    );
    assert.equal(populatedCurl.decision, 'allow');

    // 5. Does not false-positive when commit messages or grep mention the CLI command
    assert.equal(
      runPreTool('git commit -m "fix: guard ctxu8 agy conversation create against blank threads"').decision,
      'allow'
    );
    assert.equal(
      runPreTool('grep -rn "ctxu8 agy conversation create" tests/').decision,
      'allow'
    );

    // 6. Respects emptySessionGuard: false in config
    fx.writeConfig({ emptySessionGuard: false });
    assert.equal(
      runPreTool('~/.contextuate/bin/ctxu8 agy conversation create --title "Disabled Guard"').decision,
      'allow'
    );
  } finally {
    fx.cleanup();
  }
});

test('PreInvocation delivers phase-targeted steering once (including mid-turn) and PreToolUse enforces hard pause/abort', () => {
  const fx = makeFixture();
  try {
    const forkDir = path.join(fx.root, 'forkestrator');
    const groupDir = path.join(forkDir, 'steer-guard-1');
    fs.mkdirSync(groupDir, { recursive: true });
    const originId = '00000000-0000-4000-8000-000000000900';
    const p1Id = '00000000-0000-4000-8000-000000000901';
    const p2Id = '00000000-0000-4000-8000-000000000902';
    const manifestPath = path.join(groupDir, 'manifest.json');

    const manifest = {
      version: 1,
      groupId: 'steer-guard-1',
      title: 'Steer Guard Test',
      originSessionId: originId,
      gateMode: 'auto',
      totalPhases: 2,
      status: 'active',
      phases: [
        { phase: 0, sessionId: originId, status: 'completed' },
        { phase: 1, sessionId: p1Id, status: 'running' },
        { phase: 2, sessionId: p2Id, status: 'running' },
      ],
      steering: [
        { seq: 1, targetPhase: 1, note: 'Phase 1 only note', createdAt: '2026-12-22T00:00:00.000Z', deliveredTo: {}, expiredAt: null },
        { seq: 2, targetPhase: 2, note: 'Phase 2 only note', createdAt: '2026-12-22T00:00:00.000Z', deliveredTo: {}, expiredAt: null },
      ],
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    // Mid-turn invocationNum=2 on Phase 1 receives ONLY Phase 1 note
    const p1Steer = evaluate(
      {
        conversationId: p1Id,
        invocationNum: 2,
        lastUserInput: 'working...',
      },
      { statePath: fx.statePath, configPath: fx.configPath, forkestratorDir: forkDir, now: 1_700_000_000 }
    );
    assert.ok(Array.isArray(p1Steer.injectSteps) && p1Steer.injectSteps.length === 1);
    const msg = p1Steer.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg, /Phase 1 only note/);
    assert.doesNotMatch(msg, /Phase 2 only note/);

    // Subsequent mid-turn invocation on Phase 1 does NOT re-deliver
    const p1Again = evaluate(
      {
        conversationId: p1Id,
        invocationNum: 3,
        lastUserInput: 'working...',
      },
      { statePath: fx.statePath, configPath: fx.configPath, forkestratorDir: forkDir, now: 1_700_000_010 }
    );
    assert.deepEqual(p1Again, {});

    // Hard pause blocks mutating tools on execution Phase 1, but allows Origin Phase 0
    const pausedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    pausedManifest.status = 'paused';
    pausedManifest.pauseHard = true;
    pausedManifest.pauseReason = 'Review needed';
    fs.writeFileSync(manifestPath, JSON.stringify(pausedManifest, null, 2));

    const p1Blocked = evaluate(
      {
        hookEventName: 'PreToolUse',
        conversationId: p1Id,
        toolCall: { name: 'edit_file', args: { Path: '/tmp/foo.js' } },
      },
      { statePath: fx.statePath, configPath: fx.configPath, forkestratorDir: forkDir }
    );
    assert.equal(p1Blocked.decision, 'deny');
    assert.match(p1Blocked.reason, /hard-paused/i);

    const originAllowed = evaluate(
      {
        hookEventName: 'PreToolUse',
        conversationId: originId,
        toolCall: { name: 'run_command', args: { CommandLine: 'echo ok' } },
      },
      { statePath: fx.statePath, configPath: fx.configPath, forkestratorDir: forkDir }
    );
    assert.equal(originAllowed.decision, 'allow');

    // Aborted group blocks mutating tools on execution Phase 2
    pausedManifest.status = 'aborted';
    pausedManifest.abortReason = 'Cancelled';
    fs.writeFileSync(manifestPath, JSON.stringify(pausedManifest, null, 2));

    const p2Aborted = evaluate(
      {
        hookEventName: 'PreToolUse',
        conversationId: p2Id,
        toolCall: { name: 'write_file', args: { Path: '/tmp/bar.js' } },
      },
      { statePath: fx.statePath, configPath: fx.configPath, forkestratorDir: forkDir }
    );
    assert.equal(p2Aborted.decision, 'deny');
    assert.match(p2Aborted.reason, /aborted/i);
  } finally {
    fx.cleanup();
  }
});
