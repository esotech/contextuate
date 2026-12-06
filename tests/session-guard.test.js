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
