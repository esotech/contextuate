import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  formatPhaseTitle,
  markForkestratorSessionRunning,
  parseForkArgs,
  runFork,
} from '../cli/agy-fork.mjs';
import { runConversation } from '../cli/agy-conversation.mjs';
import { ensureUserConfig, getForkestratorConfig } from '../cli/runtime-config.mjs';
import { evaluate, syncForkestratorPhaseRunning } from '../harnesses/antigravity/hooks/session-guard.mjs';

function makeTempDir(prefix = 'ctxu8-fork-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockFetch() {
  const calls = [];
  let seq = 1;
  const fetchImpl = async (url, init = {}) => {
    const method = String(url).split('/').pop();
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ method, body });

    if (method === 'CreateConversation') {
      const id = `11111111-1111-4111-8111-${String(seq++).padStart(12, '0')}`;
      const payload = {
        conversation: {
          id,
          metadata: {
            projectId: body.projectId || 'proj-1',
            tags: body.tags || [],
          },
          annotations: {
            title: body.title || '',
          },
          state: { runState: 'RUN_STATE_IDLE' },
        },
      };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(payload),
        json: async () => payload,
      };
    }

    if (method === 'UpdateConversation') {
      const payload = {
        conversation: {
          id: body.conversationId,
          annotations: { ...(body.annotations || {}) },
        },
      };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(payload),
        json: async () => payload,
      };
    }

    if (method === 'GetConversation') {
      const payload = {
        conversation: {
          id: body.conversationId,
          state: { runState: 'RUN_STATE_RUNNING' },
        },
      };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(payload),
        json: async () => payload,
      };
    }

    throw new Error(`Unexpected mock method: ${method}`);
  };
  return { fetchImpl, calls };
}

test('runtime-config seeds structured forkestrator defaults', () => {
  const tmp = makeTempDir('ctxu8-cfg-');
  const configPath = path.join(tmp, 'config.json');
  const { config } = ensureUserConfig({ configPath });
  assert.equal(config.forkestrator.enabled, true);
  assert.equal(config.forkestrator.defaultGateMode, 'auto');
  assert.equal(config.forkestrator.maxPhases, 12);
  assert.equal(config.forkestrator.maxExpansionsPerPhase, 4);
  assert.equal(config.forkestrator.maxDynamicPhases, 6);
  assert.equal(config.forkestrator.defaultModel, 'gemini-4-neon-medium');
  assert.equal(config.forkestrator.snapshotHandoff, true);
  assert.equal(config.forkestrator.autoArchiveOnClose, false);

  const loaded = getForkestratorConfig({ configPath });
  assert.equal(loaded.defaultGateMode, 'auto');
  assert.equal(loaded.maxExpansionsPerPhase, 4);
  assert.equal(loaded.maxDynamicPhases, 6);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('agy conversation create fixes provenance check and supports --group', async () => {
  const { fetchImpl, calls } = makeMockFetch();
  const originId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const res = await runConversation({
    subaction: 'create',
    title: 'Phase 2',
    group: 'my-group-123',
    model: 'gemini-4-neon-medium',
    models: [{ id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' }],
    prompt: `Read /tmp/brain/${originId}/plan.md and continue.`,
    lsAddress: '127.0.0.1:12345',
    csrfToken: 'tok',
    quiet: true,
    fetchImpl,
    env: {
      ANTIGRAVITY_CONVERSATION_ID: originId,
      ANTIGRAVITY_PROJECT_ID: 'proj-1',
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.groupId, 'my-group-123');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, 'CreateConversation');
  // Provenance MUST be prepended even though originId appears inside a file path in the prompt
  assert.match(calls[0].body.prompt[0].text, /^\[Spawned from conversation aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/);
  assert.equal(calls[1].method, 'UpdateConversation');
  assert.equal(calls[1].body.annotations.conversationGroupId, 'my-group-123');
});

test('fork init -> next -> idempotency -> depth cap -> search -> close -> prune lifecycle', async () => {
  const tmp = makeTempDir('ctxu8-fork-life-');
  const baseDir = path.join(tmp, 'forkestrator');
  const configPath = path.join(tmp, 'config.json');
  const { fetchImpl, calls } = makeMockFetch();
  const originId = '00000000-0000-4000-8000-000000000000';
  const models = [
    {
      id: 'gemini-4-neon-medium',
      name: 'Gemini 4 Neon (Medium)',
      baseId: 'gemini-4-neon',
      thinking: 'medium',
    },
  ];
  const common = {
    baseDir,
    configPath,
    lsAddress: '127.0.0.1:12345',
    csrfToken: 'tok',
    models,
    quiet: true,
    fetchImpl,
    env: {
      ANTIGRAVITY_CONVERSATION_ID: originId,
      ANTIGRAVITY_PROJECT_ID: 'proj-1',
    },
  };

  // 1. Init
  const initRes = await runFork({
    ...parseForkArgs(['init', '--title', 'UI Migration', '--phases', '2', '--group', 'ui-mig-1']),
    ...common,
  });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.groupId, 'ui-mig-1');
  assert.equal(initRes.stampedOrigin, true);
  assert.equal(initRes.manifest.phases[0].title, '[P0/2] UI Migration');
  const originUpdate = calls.find(
    (c) => c.method === 'UpdateConversation' && c.body.conversationId === originId,
  );
  assert.equal(originUpdate.body.annotations.conversationGroupId, 'ui-mig-1');
  assert.equal(originUpdate.body.annotations.title, '[P0/2] UI Migration');
  assert.ok(fs.existsSync(initRes.paths.manifestPath));
  assert.ok(fs.existsSync(initRes.paths.specPath));
  assert.ok(fs.existsSync(initRes.paths.handoffPath));
  assert.ok(fs.existsSync(path.join(initRes.paths.sessionsDir, `00-${originId}.json`)));

  // 2. Next (Phase 1)
  const p1Res = await runFork({
    ...parseForkArgs([
      'next',
      'ui-mig-1',
      '--subtitle',
      'Core Nav',
      '--summary',
      'Master spec ready',
      '--discoveries',
      'Use workspace inherit for worktree workers.',
    ]),
    ...common,
  });
  assert.equal(p1Res.ok, true);
  assert.equal(p1Res.phase, 1);
  assert.ok(p1Res.snapshotPath && fs.existsSync(p1Res.snapshotPath));
  assert.ok(fs.existsSync(path.join(initRes.paths.sessionsDir, `01-${p1Res.conversationId}.json`)));
  const handoffText = fs.readFileSync(initRes.paths.handoffPath, 'utf8');
  assert.match(handoffText, /Use workspace inherit for worktree workers/);

  // Verify CreateConversation got phase-prefixed title + Forkestrator header + tags + UpdateConversation got groupId
  const createCall = calls.find((c) => c.method === 'CreateConversation');
  assert.ok(createCall);
  assert.equal(createCall.body.title, '[P1/2] UI Migration (Core Nav)');
  assert.match(createCall.body.prompt[0].text, /^\[Forkestrator group=ui-mig-1 phase=1\/2/);
  assert.ok(createCall.body.tags.includes('fork:ui-mig-1'));
  const groupUpdate = calls.find(
    (c) => c.method === 'UpdateConversation' && c.body.conversationId === p1Res.conversationId,
  );
  assert.equal(groupUpdate.body.annotations.conversationGroupId, 'ui-mig-1');

  // 3. Idempotency lock: re-spawning phase 1 without --force must fail
  await assert.rejects(
    () =>
      runFork({
        ...parseForkArgs(['next', 'ui-mig-1', '--phase', '1']),
        ...common,
      }),
    /already spawned/i,
  );

  // 4. Mark Phase 1 running via session-guard hook helper
  const hookRes = syncForkestratorPhaseRunning(
    p1Res.conversationId,
    `[Forkestrator group=ui-mig-1 phase=1/2]`,
    1700000000,
    { forkestratorDir: baseDir, hasTranscriptFile: false },
  );
  assert.equal(hookRes?.updated, true);
  const afterHook = JSON.parse(fs.readFileSync(initRes.paths.manifestPath, 'utf8'));
  assert.equal(afterHook.phases.find((p) => p.phase === 1).status, 'running');

  // 5. Next (Phase 2)
  const p2Res = await runFork({
    ...parseForkArgs(['next', 'ui-mig-1', '--subtitle', 'Final QA']),
    ...common,
    env: { ANTIGRAVITY_CONVERSATION_ID: p1Res.conversationId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  });
  assert.equal(p2Res.phase, 2);

  // 6. Depth cap: Phase 3 exceeds totalPhases (2)
  await assert.rejects(
    () =>
      runFork({
        ...parseForkArgs(['next', 'ui-mig-1']),
        ...common,
      }),
    /exceeds chain limit/i,
  );

  // 7. Search finds discoveries in handoff.md
  const searchRes = await runFork({
    ...parseForkArgs(['search', 'worktree workers']),
    ...common,
  });
  assert.equal(searchRes.count, 1);
  assert.equal(searchRes.matches[0].groupId, 'ui-mig-1');

  // 8. Close preserves artifacts and optionally archives
  const closeRes = await runFork({
    ...parseForkArgs(['close', 'ui-mig-1', '--archive', '--summary', 'All 2 phases green']),
    ...common,
  });
  assert.equal(closeRes.ok, true);
  assert.equal(closeRes.manifest.status, 'completed');
  assert.equal(closeRes.archived.length, 3);
  assert.ok(fs.existsSync(initRes.paths.handoffPath));

  // 9. Prune dry-run vs real prune
  const dryPrune = await runFork({
    ...parseForkArgs(['prune', '--group', 'ui-mig-1', '--dry-run']),
    ...common,
  });
  assert.equal(dryPrune.count, 1);
  assert.ok(fs.existsSync(initRes.paths.groupDir));

  const realPrune = await runFork({
    ...parseForkArgs(['prune', '--group', 'ui-mig-1']),
    ...common,
  });
  assert.equal(realPrune.count, 1);
  assert.equal(fs.existsSync(initRes.paths.groupDir), false);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('fork next in gated mode uses Brief & Wait prompt, enforces PreToolUse read-only Turn 1, and unlocks on Turn 2', async () => {
  const tmp = makeTempDir('ctxu8-fork-gated-');
  const baseDir = path.join(tmp, 'forkestrator');
  const configPath = path.join(tmp, 'config.json');
  const statePath = path.join(tmp, 'sg-state.json');
  const transcriptPath = path.join(tmp, 'p1-transcript.jsonl');
  const { fetchImpl, calls } = makeMockFetch();
  const models = [
    {
      id: 'gemini-4-neon-medium',
      name: 'Gemini 4 Neon (Medium)',
      baseId: 'gemini-4-neon',
      thinking: 'medium',
    },
  ];
  const common = {
    baseDir,
    configPath,
    lsAddress: '127.0.0.1:12345',
    csrfToken: 'tok',
    models,
    quiet: true,
    fetchImpl,
    env: { ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  };

  await runFork({
    ...parseForkArgs(['init', '--title', 'Gated Rollout', '--phases', '2', '--gate', 'gated', '--group', 'gated-1']),
    ...common,
  });

  const nextRes = await runFork({
    ...parseForkArgs(['next', 'gated-1']),
    ...common,
  });
  assert.equal(nextRes.gateMode, 'gated');
  const createCall = calls.find((c) => c.method === 'CreateConversation');
  assert.ok(Array.isArray(createCall.body.prompt) && createCall.body.prompt.length === 1);
  const kickoffPrompt = createCall.body.prompt[0].text;
  assert.match(kickoffPrompt, /^\[Forkestrator group=gated-1 phase=1\/2 gate=gated\b/);
  assert.match(kickoffPrompt, /Gate Mode: Brief & Wait/i);
  assert.equal(fs.existsSync(path.join(nextRes.paths.sessionsDir, '01-pending-prompt.md')), false);

  // Turn 1: Antigravity writes step_index 0 USER_INPUT to transcript BEFORE firing PreInvocation
  fs.writeFileSync(
    transcriptPath,
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-04-01T12:00:00Z',
      content: kickoffPrompt,
    }) + '\n',
    'utf8',
  );

  // Turn 1 PreInvocation: keeps status='gated' and records briefedAt (does NOT unlock yet)
  const turn1PreInv = evaluate(
    {
      conversationId: nextRes.conversationId,
      lastUserInput: kickoffPrompt,
      transcriptPath,
      modelName: 'gemini-4-neon-medium',
      invocationNum: 1,
    },
    { configPath, forkestratorDir: baseDir, statePath },
  );
  assert.deepEqual(turn1PreInv, {});
  let manifest = JSON.parse(fs.readFileSync(nextRes.paths.manifestPath, 'utf8'));
  let p1 = manifest.phases.find((p) => p.phase === 1);
  assert.equal(p1.status, 'gated');
  assert.ok(p1.briefedAt, 'Turn 1 Brief & Wait should record briefedAt');
  assert.equal(p1.startedAt, null);

  // Turn 1 PreToolUse: mutating/execution tools are denied while gated; read_file is allowed
  for (const blockedTool of ['write_file', 'edit_file', 'run_command', 'invoke_subagent', 'swarm']) {
    const denyRes = evaluate(
      {
        hookEventName: 'PreToolUse',
        conversationId: nextRes.conversationId,
        toolCall: { name: blockedTool, args: blockedTool === 'run_command' ? { CommandLine: 'git status' } : {} },
      },
      { configPath, forkestratorDir: baseDir, statePath },
    );
    assert.equal(denyRes.decision, 'deny', `Expected ${blockedTool} to be denied during Brief & Wait`);
    assert.match(denyRes.reason, /Brief & Wait/i);
  }
  const readAllow = evaluate(
    {
      hookEventName: 'PreToolUse',
      conversationId: nextRes.conversationId,
      toolCall: { name: 'read_file', args: { Path: nextRes.paths.handoffPath } },
    },
    { configPath, forkestratorDir: baseDir, statePath },
  );
  assert.equal(readAllow.decision, 'allow');

  // Config toggle: forkGateGuard: false disables PreToolUse gate enforcement
  fs.writeFileSync(
    configPath,
    JSON.stringify({ hooks: { sessionGuard: { enabled: true, settings: { forkGateGuard: false } } } }),
    'utf8',
  );
  const disabledGateAllow = evaluate(
    {
      hookEventName: 'PreToolUse',
      conversationId: nextRes.conversationId,
      toolCall: { name: 'edit_file', args: { Path: '/tmp/foo.js' } },
    },
    { configPath, forkestratorDir: baseDir, statePath },
  );
  assert.equal(disabledGateAllow.decision, 'allow');
  fs.rmSync(configPath, { force: true });

  // Turn 1 completes -> PLANNER_RESPONSE written to transcript
  fs.appendFileSync(
    transcriptPath,
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-04-01T12:00:05Z',
      model: 'gemini-4-neon-medium',
      input_tokens: 1200,
      cache_read_tokens: 0,
      output_tokens: 200,
      content: 'Phase 1 Gate Brief... Want me to proceed?',
    }) + '\n',
    'utf8',
  );

  // Turn 2 PreInvocation: user replies -> unlocks gated -> running (sets startedAt & approvedAt)
  const turn2PreInv = evaluate(
    {
      conversationId: nextRes.conversationId,
      lastUserInput: 'Approved, go ahead with Phase 1.',
      transcriptPath,
      modelName: 'gemini-4-neon-medium',
      invocationNum: 1,
    },
    { configPath, forkestratorDir: baseDir, statePath },
  );
  assert.deepEqual(turn2PreInv, {});
  manifest = JSON.parse(fs.readFileSync(nextRes.paths.manifestPath, 'utf8'));
  p1 = manifest.phases.find((p) => p.phase === 1);
  assert.equal(p1.status, 'running');
  assert.ok(p1.startedAt);
  assert.ok(p1.approvedAt);

  // Turn 2 PreToolUse: mutating tools are now allowed
  const allowAfterApproval = evaluate(
    {
      hookEventName: 'PreToolUse',
      conversationId: nextRes.conversationId,
      toolCall: { name: 'edit_file', args: { Path: '/tmp/foo.js' } },
    },
    { configPath, forkestratorDir: baseDir, statePath },
  );
  assert.equal(allowAfterApproval.decision, 'allow');

  // markForkestratorSessionRunning on already-running phase is idempotent
  const markedAgain = markForkestratorSessionRunning(nextRes.conversationId, { baseDir });
  assert.equal(markedAgain?.updated, false);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('session-guard recovers legacy idle gated thread with pending-prompt.md even when transcript.jsonl already exists', async () => {
  const tmp = makeTempDir('ctxu8-fork-legacy-gated-');
  const baseDir = path.join(tmp, 'forkestrator');
  const configPath = path.join(tmp, 'config.json');
  const statePath = path.join(tmp, 'sg-state.json');
  const transcriptPath = path.join(tmp, 'legacy-transcript.jsonl');
  const { fetchImpl } = makeMockFetch();
  const models = [
    { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)', baseId: 'gemini-4-neon', thinking: 'medium' },
  ];
  const common = {
    baseDir,
    configPath,
    lsAddress: '127.0.0.1:12345',
    csrfToken: 'tok',
    models,
    quiet: true,
    fetchImpl,
    env: { ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  };

  await runFork({
    ...parseForkArgs(['init', '--title', 'Legacy Gated', '--phases', '2', '--gate', 'gated', '--group', 'legacy-1']),
    ...common,
  });
  const nextRes = await runFork({
    ...parseForkArgs(['next', 'legacy-1']),
    ...common,
  });

  // Simulate legacy v3.4.0 state: parked 01-pending-prompt.md + user sends manual first message
  // AFTER Antigravity already created transcript.jsonl with step 0 USER_INPUT.
  const pendingPath = path.join(nextRes.paths.sessionsDir, '01-pending-prompt.md');
  fs.writeFileSync(
    pendingPath,
    '[Forkestrator group=legacy-1 phase=1/2]\nRead handoff.md and run Phase 1.',
    'utf8',
  );
  fs.writeFileSync(
    transcriptPath,
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-04-01T12:00:00Z',
      content: 'Hello is this thread broken?',
    }) + '\n',
    'utf8',
  );

  const res = evaluate(
    {
      conversationId: nextRes.conversationId,
      lastUserInput: 'Hello is this thread broken?',
      transcriptPath,
      modelName: 'gemini-4-neon-medium',
      invocationNum: 1,
    },
    { configPath, forkestratorDir: baseDir, statePath },
  );

  // Hook must inject the parked prompt and flip status from gated -> running!
  assert.ok(Array.isArray(res.injectSteps) && res.injectSteps.length === 1);
  assert.match(res.injectSteps[0].systemMessage.systemMessage, /Pending Handoff Recovered/);
  assert.match(res.injectSteps[0].systemMessage.systemMessage, /Read handoff\.md and run Phase 1/);
  assert.equal(fs.existsSync(pendingPath), false);
  assert.equal(fs.existsSync(path.join(nextRes.paths.sessionsDir, '01-pending-prompt.delivered.md')), true);

  const manifest = JSON.parse(fs.readFileSync(nextRes.paths.manifestPath, 'utf8'));
  const p1 = manifest.phases.find((p) => p.phase === 1);
  assert.equal(p1.status, 'running');
  assert.ok(p1.startedAt);

  // fork close also transitions gated phases cleanly when closed early
  await runFork({
    ...parseForkArgs(['init', '--title', 'Close Gated', '--phases', '2', '--gate', 'gated', '--group', 'close-gated-1']),
    ...common,
  });
  await runFork({
    ...parseForkArgs(['next', 'close-gated-1']),
    ...common,
  });
  const closeRes = await runFork({
    ...parseForkArgs(['close', 'close-gated-1', '--summary', 'Closed while gated']),
    ...common,
  });
  assert.equal(closeRes.manifest.phases.find((p) => p.phase === 1).status, 'completed');

  fs.rmSync(tmp, { recursive: true, force: true });
});


test('fork next with explicit --model does not downgrade thinking to forkCfg.defaultThinking', async () => {
  const tmp = makeTempDir('ctxu8-fork-model-');
  const baseDir = path.join(tmp, 'forkestrator');
  const configPath = path.join(tmp, 'config.json');
  const { fetchImpl, calls } = makeMockFetch();
  const models = [
    { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', baseId: 'gemini-4-neon', thinking: 'medium' },
    { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)', baseId: 'gemini-helium', thinking: 'medium' },
    { id: 'gemini-helium-high', label: 'Gemini Helium (High)', baseId: 'gemini-helium', thinking: 'high' },
  ];
  const common = {
    baseDir,
    configPath,
    lsAddress: '127.0.0.1:12345',
    csrfToken: 'tok',
    models,
    quiet: true,
    fetchImpl,
    env: {
      ANTIGRAVITY_CONVERSATION_ID: '00000000-0000-4000-8000-000000000000',
      ANTIGRAVITY_PROJECT_ID: 'proj-1',
    },
  };

  await runFork({
    ...parseForkArgs(['init', '--title', 'Helium Phase', '--phases', '2', '--group', 'helium-1']),
    ...common,
  });

  const nextRes = await runFork({
    ...parseForkArgs(['next', 'helium-1', '--subtitle', 'Fast Test Phase', '--model', 'gemini-helium-high']),
    ...common,
  });
  assert.equal(nextRes.ok, true);
  assert.equal(nextRes.model, 'gemini-helium-high');
  const createCall = calls.find((c) => c.method === 'CreateConversation');
  assert.equal(createCall.body.model, 'gemini-helium-high');

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('fork next preserves suffixed or orchestrator forkCfg.defaultModel without applying defaultThinking', async () => {
  const tmp = makeTempDir('ctxu8-fork-cfgmodel-');
  const baseDir = path.join(tmp, 'forkestrator');
  const configPath = path.join(tmp, 'config.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({ forkestrator: { defaultModel: 'gemini-pro-orchestrator-neon', defaultThinking: 'medium' } }),
    'utf8',
  );
  const { fetchImpl } = makeMockFetch();
  const models = [
    { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', baseId: 'gemini-pro-orchestrator-neon', thinking: null },
    { id: 'gemini-helium-high', label: 'Gemini Helium (High)', baseId: 'gemini-helium', thinking: 'high' },
  ];
  const common = {
    baseDir,
    configPath,
    lsAddress: '127.0.0.1:12345',
    csrfToken: 'tok',
    models,
    quiet: true,
    fetchImpl,
    env: {
      ANTIGRAVITY_CONVERSATION_ID: '00000000-0000-4000-8000-000000000000',
      ANTIGRAVITY_PROJECT_ID: 'proj-1',
    },
  };

  await runFork({
    ...parseForkArgs(['init', '--title', 'Orch Default', '--phases', '2', '--group', 'orch-1']),
    ...common,
  });

  const nextRes = await runFork({
    ...parseForkArgs(['next', 'orch-1', '--subtitle', 'Phase 1']),
    ...common,
  });
  assert.equal(nextRes.ok, true);
  assert.equal(nextRes.model, 'gemini-pro-orchestrator-neon');

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('fork next --dry-run leaves handoff, snapshots, and prior phase untouched', async () => {
  const tmp = makeTempDir('ctxu8-fork-dryrun-');
  const baseDir = path.join(tmp, 'forkestrator');
  const configPath = path.join(tmp, 'config.json');
  const { fetchImpl, calls } = makeMockFetch();
  const originId = '00000000-0000-4000-8000-000000000001';
  const models = [
    { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', baseId: 'gemini-4-neon', thinking: 'medium' },
  ];
  const common = {
    baseDir,
    configPath,
    lsAddress: '127.0.0.1:12345',
    csrfToken: 'tok',
    models,
    quiet: true,
    fetchImpl,
    env: { ANTIGRAVITY_CONVERSATION_ID: originId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  };

  const initRes = await runFork({
    ...parseForkArgs(['init', '--title', 'Dry Run Test', '--phases', '2', '--group', 'dry-1']),
    ...common,
  });
  const handoffBefore = fs.readFileSync(initRes.paths.handoffPath, 'utf8');
  const manifestBefore = JSON.parse(fs.readFileSync(initRes.paths.manifestPath, 'utf8'));

  const dryRes = await runFork({
    ...parseForkArgs([
      'next',
      'dry-1',
      '--subtitle',
      'Preview',
      '--discoveries',
      'Should NOT be written',
      '--summary',
      'Should NOT mark completed',
      '--dry-run',
    ]),
    ...common,
  });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(calls.filter((c) => c.method === 'CreateConversation').length, 0);

  const handoffAfter = fs.readFileSync(initRes.paths.handoffPath, 'utf8');
  const manifestAfter = JSON.parse(fs.readFileSync(initRes.paths.manifestPath, 'utf8'));
  assert.equal(handoffAfter, handoffBefore);
  assert.equal(manifestAfter.phases[0].status, 'running');
  assert.equal(manifestAfter.phases[0].summary, null);
  assert.equal(manifestAfter.updatedAt, manifestBefore.updatedAt);
  const sessionFiles = fs.readdirSync(initRes.paths.sessionsDir);
  assert.equal(sessionFiles.some((f) => f.endsWith('.handoff.md')), false);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('fork next validates model and prompt-file before mutating disk so retries do not duplicate discoveries', async () => {
  const tmp = makeTempDir('ctxu8-fork-validate-');
  const baseDir = path.join(tmp, 'forkestrator');
  const configPath = path.join(tmp, 'config.json');
  const { fetchImpl } = makeMockFetch();
  const originId = '00000000-0000-4000-8000-000000000002';
  const models = [
    { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', baseId: 'gemini-4-neon', thinking: 'medium' },
  ];
  const common = {
    baseDir,
    configPath,
    lsAddress: '127.0.0.1:12345',
    csrfToken: 'tok',
    models,
    quiet: true,
    fetchImpl,
    env: { ANTIGRAVITY_CONVERSATION_ID: originId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  };

  const initRes = await runFork({
    ...parseForkArgs(['init', '--title', 'Validate First', '--phases', '2', '--group', 'val-1']),
    ...common,
  });
  const handoffBefore = fs.readFileSync(initRes.paths.handoffPath, 'utf8');

  // Invalid model must reject without mutating handoff or Phase 0 status
  await assert.rejects(
    () =>
      runFork({
        ...parseForkArgs([
          'next',
          'val-1',
          '--model',
          'does-not-exist',
          '--discoveries',
          'Only once discovery',
        ]),
        ...common,
      }),
    /Could not resolve model/,
  );
  assert.equal(fs.readFileSync(initRes.paths.handoffPath, 'utf8'), handoffBefore);
  assert.equal(
    JSON.parse(fs.readFileSync(initRes.paths.manifestPath, 'utf8')).phases[0].status,
    'running',
  );

  // Missing prompt-file must also reject without mutating disk
  await assert.rejects(
    () =>
      runFork({
        ...parseForkArgs([
          'next',
          'val-1',
          '--prompt-file',
          path.join(tmp, 'missing-prompt.md'),
          '--discoveries',
          'Only once discovery',
        ]),
        ...common,
      }),
    /ENOENT/,
  );
  assert.equal(fs.readFileSync(initRes.paths.handoffPath, 'utf8'), handoffBefore);

  // Valid retry writes discovery block exactly once
  const okRes = await runFork({
    ...parseForkArgs(['next', 'val-1', '--discoveries', 'Only once discovery']),
    ...common,
  });
  assert.equal(okRes.ok, true);
  const handoffAfter = fs.readFileSync(initRes.paths.handoffPath, 'utf8');
  const occurrences = handoffAfter.split('Only once discovery').length - 1;
  assert.equal(occurrences, 1);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('fork close updates final phase commitSha and honors --commit', async () => {
  const tmp = makeTempDir('ctxu8-fork-close-sha-');
  const baseDir = path.join(tmp, 'forkestrator');
  const configPath = path.join(tmp, 'config.json');
  const { fetchImpl } = makeMockFetch();
  const originId = '00000000-0000-4000-8000-000000000003';
  const models = [
    { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', baseId: 'gemini-4-neon', thinking: 'medium' },
  ];
  let currentSha = 'aaa1111';
  const mockExec = (cmd, args) => {
    if (args[0] === 'rev-parse' && args[1] === '--short') return `${currentSha}\n`;
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return 'main\n';
    return '';
  };
  const common = {
    baseDir,
    configPath,
    lsAddress: '127.0.0.1:12345',
    csrfToken: 'tok',
    models,
    quiet: true,
    fetchImpl,
    execImpl: mockExec,
    env: { ANTIGRAVITY_CONVERSATION_ID: originId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  };

  await runFork({
    ...parseForkArgs(['init', '--title', 'Close SHA', '--phases', '2', '--group', 'sha-1']),
    ...common,
  });
  await runFork({
    ...parseForkArgs(['next', 'sha-1', '--subtitle', 'Phase 1']),
    ...common,
  });
  currentSha = 'bbb2222';
  const p2Res = await runFork({
    ...parseForkArgs(['next', 'sha-1', '--subtitle', 'Phase 2']),
    ...common,
  });
  assert.equal(p2Res.manifest.phases.find((p) => p.phase === 2).commitSha, 'bbb2222');

  // Final phase produces ccc3333; close must overwrite seeded bbb2222
  currentSha = 'ccc3333';
  const closeRes = await runFork({
    ...parseForkArgs(['close', 'sha-1', '--summary', 'Done']),
    ...common,
  });
  assert.equal(closeRes.manifest.phases.find((p) => p.phase === 2).commitSha, 'ccc3333');
  const ledger2 = JSON.parse(
    fs.readFileSync(path.join(closeRes.paths.sessionsDir, `02-${p2Res.conversationId}.json`), 'utf8'),
  );
  assert.equal(ledger2.commitSha, 'ccc3333');

  // Explicit --commit overrides detected git SHA
  await runFork({
    ...parseForkArgs(['init', '--title', 'Close Explicit SHA', '--phases', '1', '--group', 'sha-2']),
    ...common,
  });
  const closeExplicit = await runFork({
    ...parseForkArgs(['close', 'sha-2', '--commit', 'ddd4444']),
    ...common,
  });
  assert.equal(closeExplicit.manifest.phases.find((p) => p.phase === 0).commitSha, 'ddd4444');

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('forkestrator.enabled false blocks init/next unless --force while keeping read/close/prune usable', async () => {
  const tmp = makeTempDir('ctxu8-fork-disabled-');
  const baseDir = path.join(tmp, 'forkestrator');
  const configPath = path.join(tmp, 'config.json');
  const { fetchImpl } = makeMockFetch();
  const models = [
    { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', baseId: 'gemini-4-neon', thinking: 'medium' },
  ];
  const common = {
    baseDir,
    configPath,
    lsAddress: '127.0.0.1:12345',
    csrfToken: 'tok',
    models,
    quiet: true,
    fetchImpl,
    env: { ANTIGRAVITY_CONVERSATION_ID: '00000000-0000-4000-8000-000000000004', ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  };

  // Seed an active group while enabled
  await runFork({
    ...parseForkArgs(['init', '--title', 'Active Before Disable', '--phases', '2', '--group', 'dis-1']),
    ...common,
  });

  // Disable forkestrator in config
  fs.writeFileSync(configPath, JSON.stringify({ forkestrator: { enabled: false } }), 'utf8');

  await assert.rejects(
    () =>
      runFork({
        ...parseForkArgs(['init', '--title', 'Should Fail', '--phases', '2', '--group', 'dis-2']),
        ...common,
      }),
    /disabled in config/i,
  );
  await assert.rejects(
    () => runFork({ ...parseForkArgs(['next', 'dis-1']), ...common }),
    /disabled in config/i,
  );

  // --force overrides disabled guard
  const forced = await runFork({
    ...parseForkArgs(['next', 'dis-1', '--force']),
    ...common,
  });
  assert.equal(forced.ok, true);

  // Read/close/prune still work when disabled
  const statusRes = await runFork({ ...parseForkArgs(['status', 'dis-1']), ...common });
  assert.equal(statusRes.ok, true);
  const listRes = await runFork({ ...parseForkArgs(['list']), ...common });
  assert.equal(listRes.count, 1);
  const closeRes = await runFork({ ...parseForkArgs(['close', 'dis-1']), ...common });
  assert.equal(closeRes.manifest.status, 'completed');
  const pruneRes = await runFork({ ...parseForkArgs(['prune', '--group', 'dis-1']), ...common });
  assert.equal(pruneRes.count, 1);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('session-guard honors forkestrator.enabled, rejects dot group IDs, and resolves dir from configPath', async () => {
  const tmp = makeTempDir('ctxu8-sg-fork-');
  const configPath = path.join(tmp, 'config.json');
  const baseDir = path.join(tmp, 'forkestrator');
  const { fetchImpl } = makeMockFetch();
  const models = [
    { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', baseId: 'gemini-4-neon', thinking: 'medium' },
  ];
  const common = {
    configPath,
    lsAddress: '127.0.0.1:12345',
    csrfToken: 'tok',
    models,
    quiet: true,
    fetchImpl,
    env: { ANTIGRAVITY_CONVERSATION_ID: '00000000-0000-4000-8000-000000000005', ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  };

  await runFork({
    ...parseForkArgs(['init', '--title', 'Config Dir Sync', '--phases', '2', '--group', 'cfg-sync-1']),
    ...common,
  });
  const spawned = await runFork({
    ...parseForkArgs(['next', 'cfg-sync-1', '--subtitle', 'Phase 1']),
    ...common,
  });

  // 1. Disabled in config -> evaluate() must NOT flip phase to running
  fs.writeFileSync(configPath, JSON.stringify({ forkestrator: { enabled: false } }), 'utf8');
  evaluate(
    {
      conversationId: spawned.conversationId,
      lastUserInput: '[Forkestrator group=cfg-sync-1 phase=1/2]\nHello',
      modelName: 'gemini-4-neon-medium',
      invocationNum: 1,
    },
    { configPath, statePath: path.join(tmp, 'sg-state.json') },
  );
  let manifest = JSON.parse(fs.readFileSync(spawned.paths.manifestPath, 'utf8'));
  assert.equal(manifest.phases.find((p) => p.phase === 1).status, 'spawned');

  // 2. Re-enabled with explicit traversal headers -> returns null without crashing
  fs.writeFileSync(configPath, JSON.stringify({ forkestrator: { enabled: true } }), 'utf8');
  assert.equal(
    syncForkestratorPhaseRunning(spawned.conversationId, '[Forkestrator group=.. phase=1/2]', 1700000000, {
      configPath,
    }),
    null,
  );
  assert.equal(
    syncForkestratorPhaseRunning(spawned.conversationId, '[Forkestrator group=. phase=1/2]', 1700000000, {
      configPath,
    }),
    null,
  );

  // 3. Enabled without forkestratorDir -> resolves sibling forkestrator/ from configPath
  evaluate(
    {
      conversationId: spawned.conversationId,
      lastUserInput: '[Forkestrator group=cfg-sync-1 phase=1/2]\nHello',
      modelName: 'gemini-4-neon-medium',
      invocationNum: 1,
    },
    { configPath, statePath: path.join(tmp, 'sg-state.json') },
  );
  manifest = JSON.parse(fs.readFileSync(spawned.paths.manifestPath, 'utf8'));
  assert.equal(manifest.phases.find((p) => p.phase === 1).status, 'running');
  assert.equal(fs.existsSync(baseDir), true);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('formatPhaseTitle prefixes phase cleanly and avoids double-prefixing', () => {
  assert.equal(
    formatPhaseTitle({ phase: 0, totalPhases: 4, title: 'UI Migration' }),
    '[P0/4] UI Migration',
  );
  assert.equal(
    formatPhaseTitle({ phase: 2, totalPhases: 4, title: 'UI Migration', subtitle: 'API Routes' }),
    '[P2/4] UI Migration (API Routes)',
  );
  assert.equal(
    formatPhaseTitle({ phase: 3, totalPhases: 0, title: 'Ad-hoc Phase' }),
    '[P3] Ad-hoc Phase',
  );
  assert.equal(
    formatPhaseTitle({ phase: 1, totalPhases: 4, title: '[P1/4] Already Prefixed' }),
    '[P1/4] Already Prefixed',
  );
  assert.equal(
    formatPhaseTitle({ phase: 1, totalPhases: 4, title: 'Phase 1: Custom' }),
    'Phase 1: Custom',
  );
  assert.equal(
    formatPhaseTitle({ phase: 1, totalPhases: 4, title: '[2026-12-21] [P1/4] Already Stamped' }),
    '[P1/4] Already Stamped',
  );
});

test('fork close --stamp date-stamps completed phase titles while preserving [PX/N] prefixes', async () => {
  const tmp = makeTempDir('ctxu8-fork-close-stamp-');
  const baseDir = path.join(tmp, 'forkestrator');
  const configPath = path.join(tmp, 'config.json');
  const { fetchImpl, calls } = makeMockFetch();
  const originId = '00000000-0000-4000-8000-000000000099';
  const models = [
    { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', baseId: 'gemini-4-neon', thinking: 'medium' },
  ];
  const day1 = new Date(2026, 11, 20, 12, 0, 0).toISOString();
  const day2 = new Date(2026, 11, 21, 12, 0, 0).toISOString();
  const common = {
    baseDir,
    configPath,
    lsAddress: '127.0.0.1:12345',
    csrfToken: 'tok',
    models,
    fetchImpl,
    env: { ANTIGRAVITY_PROJECT_ID: 'proj-1', ANTIGRAVITY_CONVERSATION_ID: originId },
    quiet: true,
    execImpl: () => '',
  };

  await runFork({
    ...parseForkArgs(['init', '--title', 'Rollout Alpha', '--phases', '2', '--group', 'stamp-close-1']),
    ...common,
    now: new Date(day1),
  });
  await runFork({
    ...parseForkArgs(['next', 'stamp-close-1', '--subtitle', 'Core API']),
    ...common,
    now: new Date(day1),
  });

  const closed = await runFork({
    ...parseForkArgs(['close', 'stamp-close-1', '--stamp', 'range']),
    ...common,
    now: new Date(day2),
  });
  assert.equal(closed.ok, true);
  assert.equal(closed.stamped.length, 2);
  assert.equal(closed.stamped[0].title, '[2026-12-20] [P0/2 · ✓] Rollout Alpha');
  assert.equal(closed.stamped[1].title, '[2026-12-20..12-21] [P1/2] Rollout Alpha (Core API)');
  const updateCalls = calls.filter((c) => c.method === 'UpdateConversation');
  assert.ok(updateCalls.some((c) => c.body?.annotations?.title === closed.stamped[1].title));

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('fork expand inserts bounded dynamic sub-phases, stamps depth=1 on spawn, and blocks recursion', async () => {
  const tmp = makeTempDir('ctxu8-fork-expand-');
  const baseDir = path.join(tmp, 'forkestrator');
  const configPath = path.join(tmp, 'config.json');
  const { fetchImpl, calls } = makeMockFetch();
  const originId = '00000000-0000-4000-8000-000000000101';
  const models = [
    { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', baseId: 'gemini-4-neon', thinking: 'medium' },
  ];
  const common = {
    baseDir,
    configPath,
    lsAddress: '127.0.0.1:12345',
    csrfToken: 'tok',
    models,
    quiet: true,
    fetchImpl,
    env: { ANTIGRAVITY_CONVERSATION_ID: originId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  };

  // Init with 2 planned phases (Phase 0 -> 1 -> 2)
  const initRes = await runFork({
    ...parseForkArgs(['init', '--title', 'Dynamic Chain', '--phases', '2', '--group', 'exp-1']),
    ...common,
  });
  assert.equal(initRes.manifest.phases[0].depth, 0);
  assert.equal(initRes.manifest.phases[0].dynamic, false);

  // Spawn Phase 1 (static, depth=0)
  const p1Res = await runFork({
    ...parseForkArgs(['next', 'exp-1', '--subtitle', 'Discovery']),
    ...common,
  });
  const p1Entry = p1Res.manifest.phases.find((p) => p.phase === 1);
  assert.equal(p1Entry.depth, 0);
  assert.equal(p1Entry.dynamic, false);

  // Verify early-completion short-circuit note is included on non-final phases
  const p1CreateCall = calls.find((c) => c.method === 'CreateConversation');
  assert.match(p1CreateCall.body.prompt[0].text, /Early completion short-circuit/i);
  assert.match(p1CreateCall.body.prompt[0].text, /ctxu8 agy fork close exp-1/);

  // Phase 1 expands by 2 dynamic sub-phases using --subphases alias
  const expRes = await runFork({
    ...parseForkArgs(['expand', 'exp-1', '--subphases', '2', '--reason', 'Split schema & backfill']),
    ...common,
    env: { ANTIGRAVITY_CONVERSATION_ID: p1Res.conversationId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  });
  assert.equal(expRes.ok, true);
  assert.equal(expRes.expandedByPhase, 1);
  assert.equal(expRes.added, 2);
  assert.deepEqual(expRes.allocatedPhases, [2, 3]);
  assert.equal(expRes.previousTotalPhases, 2);
  assert.equal(expRes.totalPhases, 4);
  assert.equal(expRes.manifest.totalPhases, 4);
  assert.equal(expRes.manifest.dynamicPhaseMap['2'].depth, 1);
  assert.equal(expRes.manifest.dynamicPhaseMap['2'].dynamic, true);
  assert.equal(expRes.manifest.dynamicPhaseMap['2'].expandedByPhase, 1);
  assert.equal(expRes.manifest.dynamicPhaseMap['3'].depth, 1);
  assert.equal(expRes.manifest.expansions.length, 1);
  assert.equal(expRes.manifest.expansions[0].reason, 'Split schema & backfill');

  // Verify handoff.md records the expansion and reason
  const handoffText = fs.readFileSync(initRes.paths.handoffPath, 'utf8');
  assert.match(handoffText, /Dynamic Expansion \(\+2 -> 4 total phases/);
  assert.match(handoffText, /Split schema & backfill/);

  // Spawn Phase 2 (dynamic slot -> depth=1, dynamic=true)
  const p2Res = await runFork({
    ...parseForkArgs(['next', 'exp-1', '--subtitle', 'Schema Split']),
    ...common,
    env: { ANTIGRAVITY_CONVERSATION_ID: p1Res.conversationId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  });
  const p2Entry = p2Res.manifest.phases.find((p) => p.phase === 2);
  assert.equal(p2Entry.depth, 1);
  assert.equal(p2Entry.dynamic, true);
  assert.equal(p2Entry.expandedByPhase, 1);
  const p2CreateCall = calls.filter((c) => c.method === 'CreateConversation')[1];
  assert.match(p2CreateCall.body.prompt[0].text, /depth=1/);
  assert.match(p2CreateCall.body.prompt[0].text, /cannot expand further/i);

  // Recursive expansion from Phase 2 (depth=1) MUST be refused (even if --from-phase 0 is passed!)
  await assert.rejects(
    () =>
      runFork({
        ...parseForkArgs(['expand', 'exp-1', '--add', '1', '--from-phase', '0']),
        ...common,
        env: { ANTIGRAVITY_CONVERSATION_ID: p2Res.conversationId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
      }),
    /dynamically created phases cannot expand further/i,
  );

  // Also refused when resolved via --from-phase 2 without conversation ID
  await assert.rejects(
    () =>
      runFork({
        ...parseForkArgs(['expand', 'exp-1', '--add', '1', '--from-phase', '2']),
        ...common,
        env: { ANTIGRAVITY_PROJECT_ID: 'proj-1' },
      }),
    /dynamically created phases cannot expand further/i,
  );

  // Spawn Phase 3 (dynamic) and Phase 4 (static, depth=0)
  const p3Res = await runFork({
    ...parseForkArgs(['next', 'exp-1', '--subtitle', 'Backfill']),
    ...common,
    env: { ANTIGRAVITY_CONVERSATION_ID: p2Res.conversationId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  });
  assert.equal(p3Res.manifest.phases.find((p) => p.phase === 3).depth, 1);

  const p4Res = await runFork({
    ...parseForkArgs(['next', 'exp-1', '--subtitle', 'Final Static Phase']),
    ...common,
    env: { ANTIGRAVITY_CONVERSATION_ID: p3Res.conversationId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  });
  const p4Entry = p4Res.manifest.phases.find((p) => p.phase === 4);
  assert.equal(p4Entry.depth, 0);
  assert.equal(p4Entry.dynamic, false);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('fork expand enforces maxExpansionsPerPhase, maxDynamicPhases, and maxPhases caps', async () => {
  const tmp = makeTempDir('ctxu8-fork-caps-');
  const baseDir = path.join(tmp, 'forkestrator');
  const configPath = path.join(tmp, 'config.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      forkestrator: {
        maxExpansionsPerPhase: 2,
        maxDynamicPhases: 3,
        maxPhases: 5,
      },
    }),
    'utf8',
  );
  const { fetchImpl } = makeMockFetch();
  const originId = '00000000-0000-4000-8000-000000000202';
  const models = [
    { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', baseId: 'gemini-4-neon', thinking: 'medium' },
  ];
  const common = {
    baseDir,
    configPath,
    lsAddress: '127.0.0.1:12345',
    csrfToken: 'tok',
    models,
    quiet: true,
    fetchImpl,
    env: { ANTIGRAVITY_CONVERSATION_ID: originId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  };

  // Group 1: Test per-phase cap (maxExpansionsPerPhase = 2) and global dynamic cap (maxDynamicPhases = 3)
  await runFork({
    ...parseForkArgs(['init', '--title', 'Caps Group 1', '--phases', '2', '--group', 'caps-1']),
    ...common,
  });

  // Phase 0 expands by 2 -> allowed (2/2 per-phase, 2/3 dynamic, 4/5 total)
  const e1 = await runFork({
    ...parseForkArgs(['expand', 'caps-1', '--add', '2']),
    ...common,
  });
  assert.equal(e1.totalPhases, 4);
  assert.deepEqual(e1.allocatedPhases, [1, 2]);

  // Phase 0 tries to expand by 1 more -> exceeds maxExpansionsPerPhase (2)
  await assert.rejects(
    () =>
      runFork({
        ...parseForkArgs(['expand', 'caps-1', '--add', '1']),
        ...common,
      }),
    /maxExpansionsPerPhase/i,
  );

  // Spawn phases 1, 2 (dynamic) and 3 (static)
  const c1 = await runFork({ ...parseForkArgs(['next', 'caps-1']), ...common });
  const c2 = await runFork({
    ...parseForkArgs(['next', 'caps-1']),
    ...common,
    env: { ANTIGRAVITY_CONVERSATION_ID: c1.conversationId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  });
  const c3 = await runFork({
    ...parseForkArgs(['next', 'caps-1']),
    ...common,
    env: { ANTIGRAVITY_CONVERSATION_ID: c2.conversationId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  });
  assert.equal(c3.manifest.phases.find((p) => p.phase === 3).depth, 0);

  // Phase 3 tries to expand by 2 -> would be 4 total dynamic > maxDynamicPhases (3)
  await assert.rejects(
    () =>
      runFork({
        ...parseForkArgs(['expand', 'caps-1', '--add', '2']),
        ...common,
        env: { ANTIGRAVITY_CONVERSATION_ID: c3.conversationId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
      }),
    /maxDynamicPhases/i,
  );

  // Phase 3 expands by 1 -> allowed (1/2 per-phase, 3/3 dynamic, 5/5 total)
  const e2 = await runFork({
    ...parseForkArgs(['expand', 'caps-1', '--add', '1']),
    ...common,
    env: { ANTIGRAVITY_CONVERSATION_ID: c3.conversationId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  });
  assert.equal(e2.totalPhases, 5);
  assert.deepEqual(e2.allocatedPhases, [4]);

  // Group 2: Test global total cap (maxPhases = 5)
  await runFork({
    ...parseForkArgs(['init', '--title', 'Caps Group 2', '--phases', '4', '--group', 'caps-2']),
    ...common,
  });

  // Expanding by 2 from 4 total -> 6 > maxPhases (5), even though per-phase (2<=2) and dynamic (2<=3) pass
  await assert.rejects(
    () =>
      runFork({
        ...parseForkArgs(['expand', 'caps-2', '--add', '2']),
        ...common,
      }),
    /exceeds maxPhases/i,
  );

  // --force overrides cap and bumps manifest.maxPhases so spawned phases succeed
  const forced = await runFork({
    ...parseForkArgs(['expand', 'caps-2', '--add', '2', '--force']),
    ...common,
  });
  assert.equal(forced.totalPhases, 6);
  assert.equal(forced.manifest.maxPhases, 6);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('fork control center: live origin title badges, report, pause/resume/abort, gate, and summary cap', async () => {
  const tmp = makeTempDir('ctxu8-fork-cc-');
  const baseDir = path.join(tmp, 'forkestrator');
  const configPath = path.join(tmp, 'config.json');
  const { fetchImpl, calls } = makeMockFetch();
  const originId = '00000000-0000-4000-8000-000000000201';

  fs.writeFileSync(
    configPath,
    JSON.stringify({ forkestrator: { maxSummaryChars: 100, originTitleStatus: true } }),
  );

  const common = {
    baseDir,
    configPath,
    lsAddress: '127.0.0.1:43210',
    csrfToken: 'tok',
    fetchImpl,
    models: [{ id: 'gemini-4-neon-medium' }],
    env: { ANTIGRAVITY_CONVERSATION_ID: originId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
    quiet: true,
    execImpl: () => '',
  };

  await runFork({
    ...parseForkArgs(['init', '--title', 'Control Epic', '--phases', '3', '--group', 'cc-1']),
    ...common,
  });

  // Spawn Phase 1 -> Origin title updates to [P0/3 · ▶ P1] Control Epic
  const p1 = await runFork({
    ...parseForkArgs(['next', 'cc-1', '--subtitle', 'Schema']),
    ...common,
  });
  assert.equal(p1.manifest.originStatusTitle, '[P0/3 · ▶ P1] Control Epic');

  // Expand by +2 -> Origin title updates to [P0/5 · ▶ P1] Control Epic
  const exp = await runFork({
    ...parseForkArgs(['expand', 'cc-1', '--add', '2', '--reason', 'Extra slices']),
    ...common,
    env: { ANTIGRAVITY_CONVERSATION_ID: p1.conversationId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  });
  assert.equal(exp.manifest.originStatusTitle, '[P0/5 · ▶ P1] Control Epic');

  // Report blocked with long summary -> capped at 100 chars and Origin title flips to ✖ P1
  const longSummary = 'Blocked on schema verification because ' + 'x'.repeat(160);
  const rep = await runFork({
    ...parseForkArgs(['report', 'cc-1', '--status', 'blocked', '--summary', longSummary]),
    ...common,
    env: { ANTIGRAVITY_CONVERSATION_ID: p1.conversationId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
  });
  assert.equal(rep.status, 'blocked');
  assert.ok(rep.summary.length <= 100);
  assert.ok(rep.summary.endsWith('…'));
  assert.equal(rep.manifest.originStatusTitle, '[P0/5 · ✖ P1] Control Epic');

  // Pause (hard) -> blocks fork next and flips Origin title to ⏹ P1
  const paused = await runFork({
    ...parseForkArgs(['pause', 'cc-1', '--hard', '--reason', 'Wait for API review']),
    ...common,
  });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.hard, true);
  assert.equal(paused.manifest.originStatusTitle, '[P0/5 · ⏹ P1] Control Epic');
  await assert.rejects(
    () => runFork({ ...parseForkArgs(['next', 'cc-1']), ...common }),
    /is paused/i,
  );

  // Resume + flip gateMode mid-flight to gated
  const resumed = await runFork({ ...parseForkArgs(['resume', 'cc-1']), ...common });
  assert.equal(resumed.status, 'active');
  const gated = await runFork({ ...parseForkArgs(['gate', 'cc-1', 'gated']), ...common });
  assert.equal(gated.gateMode, 'gated');

  // Spawn Phase 2 (now gated) -> Origin title flips to ⏸ P2
  const p2 = await runFork({
    ...parseForkArgs(['next', 'cc-1', '--subtitle', 'API', '--summary', 'Phase 1 unblocked and passed']),
    ...common,
  });
  assert.equal(p2.gateMode, 'gated');
  assert.equal(p2.manifest.originStatusTitle, '[P0/5 · ⏸ P2] Control Epic');

  // Close -> Origin title flips to ✓
  const closed = await runFork({
    ...parseForkArgs(['close', 'cc-1', '--summary', 'All done']),
    ...common,
  });
  assert.equal(closed.manifest.originStatusTitle, '[P0/5 · ✓] Control Epic');
  assert.ok(
    calls.some(
      (c) =>
        c.method === 'UpdateConversation' &&
        c.body?.conversationId === originId &&
        c.body?.annotations?.title === '[P0/5 · ✓] Control Epic',
    ),
  );

  // Abort test on a second group
  await runFork({
    ...parseForkArgs(['init', '--title', 'Abortable', '--phases', '2', '--group', 'cc-abort']),
    ...common,
  });
  const aborted = await runFork({
    ...parseForkArgs(['abort', 'cc-abort', '--reason', 'Superseded']),
    ...common,
  });
  assert.equal(aborted.status, 'aborted');
  assert.equal(aborted.manifest.originStatusTitle, '[P0/2 · ⏹ aborted] Abortable');

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('fork steer targets specific phases without leaking across boundaries and surfaces missed notes', async () => {
  const tmp = makeTempDir('ctxu8-fork-steer-');
  const baseDir = path.join(tmp, 'forkestrator');
  const configPath = path.join(tmp, 'config.json');
  const { fetchImpl, calls } = makeMockFetch();
  const originId = '00000000-0000-4000-8000-000000000202';

  const common = {
    baseDir,
    configPath,
    lsAddress: '127.0.0.1:43210',
    csrfToken: 'tok',
    fetchImpl,
    models: [{ id: 'gemini-4-neon-medium' }],
    env: { ANTIGRAVITY_CONVERSATION_ID: originId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
    quiet: true,
    execImpl: () => '',
  };

  await runFork({
    ...parseForkArgs(['init', '--title', 'Steer Epic', '--phases', '3', '--group', 'steer-1']),
    ...common,
  });
  await runFork({ ...parseForkArgs(['next', 'steer-1', '--subtitle', 'P1']), ...common });

  // Queue three steering notes: one for P1 (undelivered before P1 completes), one for P2, one for all
  const s1 = await runFork({
    ...parseForkArgs(['steer', 'steer-1', '--phase', '1', '--note', 'Only for Phase 1']),
    ...common,
  });
  assert.equal(s1.steering.targetPhase, 1);

  const s2 = await runFork({
    ...parseForkArgs(['steer', 'steer-1', '--phase', '2', '--note', 'Use v2 adapter in Phase 2']),
    ...common,
  });
  assert.equal(s2.steering.targetPhase, 2);

  const sAll = await runFork({
    ...parseForkArgs(['steer', 'steer-1', '--phase', 'all', '--note', 'Do not touch migrations']),
    ...common,
  });
  assert.equal(sAll.steering.targetPhase, 'all');

  // Advance to Phase 2 -> P1's undelivered note expires (never leaks to P2!), P2 & all notes are injected
  const p2 = await runFork({
    ...parseForkArgs(['next', 'steer-1', '--subtitle', 'P2', '--summary', 'P1 done']),
    ...common,
  });
  const createP2 = calls.filter((c) => c.method === 'CreateConversation')[1];
  const p2Prompt = createP2.body.prompt[0].text;
  assert.doesNotMatch(p2Prompt, /Only for Phase 1/);
  assert.match(p2Prompt, /Use v2 adapter in Phase 2/);
  assert.match(p2Prompt, /Do not touch migrations/);

  const manifest = p2.manifest;
  const expiredS1 = manifest.steering.find((s) => s.seq === 1);
  assert.ok(expiredS1.expiredAt, 'Missed Phase 1 steering must be marked expired');
  assert.ok(manifest.steering.find((s) => s.seq === 2).deliveredTo['2']);
  assert.ok(manifest.steering.find((s) => s.seq === 3).deliveredTo['2']);

  // Watch surfaces missedSteering and clickable phase index
  const watched = await runFork({
    ...parseForkArgs(['watch', 'steer-1', '--once']),
    ...common,
  });
  assert.equal(watched.missedSteering.length, 1);
  assert.equal(watched.missedSteering[0].seq, 1);
  assert.equal(watched.index.length, 2);
  assert.match(watched.index[0].markdownLink, /^\[Phase 1\]\(conversation:\/\//);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('fork watch polls until manifest changes and detects live IDLE stall', async () => {
  const tmp = makeTempDir('ctxu8-fork-watch-');
  const baseDir = path.join(tmp, 'forkestrator');
  const configPath = path.join(tmp, 'config.json');
  const { fetchImpl } = makeMockFetch();
  const originId = '00000000-0000-4000-8000-000000000203';

  const common = {
    baseDir,
    configPath,
    lsAddress: '127.0.0.1:43210',
    csrfToken: 'tok',
    fetchImpl,
    models: [{ id: 'gemini-4-neon-medium' }],
    env: { ANTIGRAVITY_CONVERSATION_ID: originId, ANTIGRAVITY_PROJECT_ID: 'proj-1' },
    quiet: true,
    execImpl: () => '',
  };

  await runFork({
    ...parseForkArgs(['init', '--title', 'Watch Epic', '--phases', '2', '--group', 'watch-1']),
    ...common,
  });
  await runFork({ ...parseForkArgs(['next', 'watch-1', '--subtitle', 'Step 1']), ...common });

  // Poll with --since <cursor>; on 1st sleep tick mutate phase 1 to running + simulate live IDLE stall
  let ticks = 0;
  const manifestPath = path.join(baseDir, 'watch-1', 'manifest.json');
  const liveFetch = async (url, init) => {
    const method = url.split('/').pop();
    if (method === 'GetConversation') {
      const body = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            conversation: {
              id: body.conversationId,
              state: { runState: ticks >= 1 ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING' },
            },
          });
        },
      };
    }
    return fetchImpl(url, init);
  };

  // Initial snapshot (live)
  const snap1 = await runFork({
    ...parseForkArgs(['watch', 'watch-1', '--once', '--live']),
    ...common,
    fetchImpl: liveFetch,
  });
  assert.ok(snap1.cursor);

  const snap2 = await runFork({
    ...parseForkArgs(['watch', 'watch-1', '--since', snap1.cursor, '--live', '--interval', '1']),
    ...common,
    fetchImpl: liveFetch,
    sleepImpl: async () => {
      ticks += 1;
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      m.phases.find((p) => p.phase === 1).status = 'running';
      fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2));
    },
  });

  assert.equal(snap2.changed, true);
  assert.equal(snap2.timedOut, false);
  assert.equal(snap2.state, 'waiting');
  assert.equal(snap2.stalledPhases.length, 1);
  assert.equal(snap2.stalledPhases[0].reason, 'idle_without_advance');
  const updatedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(updatedManifest.originStatusTitle, '[P0/2 · ⏸ P1] Watch Epic');

  fs.rmSync(tmp, { recursive: true, force: true });
});
