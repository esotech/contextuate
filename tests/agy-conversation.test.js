import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AGY_SUBCOMMANDS, parseAgyArgs, runAgy } from '../cli/agy.mjs';
import {
  consumeConfirmToken,
  isUuid,
  issueConfirmToken,
  normalizeLoopbackAddress,
  parseAgyModelsOutput,
  parseConversationArgs,
  resolveDefaultModel,
  resolveModelSpec,
  runConversation,
} from '../cli/agy-conversation.mjs';

const SAMPLE_MODELS_RAW = `
\r⠋ Fetching available models...
gemini-4-neon-high             Gemini 4 Neon (High)
gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)
gemini-4-neon-medium           Gemini 4 Neon (Medium)
gemini-4-neon-low              Gemini 4 Neon (Low)
gemini-4-carbon-high           Gemini 4 Carbon (High)
gemini-4-hydrogen-low          Gemini 4 Hydrogen (Low)
claude-opus-5-5-high           Claude Opus 5.5 (High)
`;

const SAMPLE_CONVS = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    metadata: { projectId: 'proj-a', createTime: '2026-12-01T10:00:00Z', tags: ['ops'] },
    annotations: { title: 'Deploy Pipeline Fix', archived: false, tags: ['ops'] },
    state: { summary: 'Fix CI release step', runState: 'RUN_STATE_IDLE', updateTime: '2026-12-05T10:00:00Z' },
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    metadata: { projectId: 'proj-a', createTime: '2026-12-02T10:00:00Z', tags: [] },
    annotations: { title: 'Deploy Pipeline Fix', archived: false },
    state: { summary: 'Newer deploy fix', runState: 'RUN_STATE_IDLE', updateTime: '2026-12-06T08:00:00Z' },
  },
  {
    id: '33333333-3333-4333-8333-333333333333',
    metadata: { projectId: 'proj-b', createTime: '2026-12-03T10:00:00Z', tags: ['archive'] },
    annotations: { title: 'Old Archived Thread', archived: true },
    state: { summary: 'Archived notes', runState: 'RUN_STATE_IDLE', updateTime: '2026-12-03T12:00:00Z' },
  },
];

function makeMockService(initial = SAMPLE_CONVS) {
  const store = new Map(initial.map((c) => [c.id, structuredClone(c)]));
  const calls = [];
  let createdSeq = 1;

  const fetchImpl = async (url, init) => {
    const method = url.split('/').pop();
    const body = JSON.parse(init.body || '{}');
    calls.push({ url, method, headers: init.headers, body, signal: init.signal });

    if (method === 'ListConversations') {
      let list = [...store.values()];
      if (!body.includeArchived) list = list.filter((c) => !c.annotations?.archived);
      if (body.projectId) list = list.filter((c) => c.metadata?.projectId === body.projectId);
      return new Response(JSON.stringify({ conversations: list }), { status: 200 });
    }
    if (method === 'GetConversation') {
      const conv = store.get(body.conversationId);
      if (!conv) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
      return new Response(JSON.stringify(conv), { status: 200 });
    }
    if (method === 'CreateConversation') {
      const id = `99999999-9999-4999-8999-${String(createdSeq++).padStart(12, '0')}`;
      const conv = {
        id,
        metadata: { projectId: body.projectId || '', tags: body.tags || [] },
        annotations: { title: body.title || '' },
        state: { summary: body.prompt?.[0]?.text || '', runState: body.prompt ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' },
      };
      store.set(id, conv);
      return new Response(JSON.stringify({ conversation: conv }), { status: 200 });
    }
    if (method === 'UpdateConversation') {
      const conv = store.get(body.conversationId);
      if (!conv) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
      conv.annotations = { ...(conv.annotations || {}), ...(body.annotations || {}) };
      return new Response(JSON.stringify(conv), { status: 200 });
    }
    if (method === 'DeleteConversation') {
      if (!store.has(body.conversationId)) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
      store.delete(body.conversationId);
      return new Response(JSON.stringify({}), { status: 200 });
    }
    return new Response(JSON.stringify({ message: `unknown method ${method}` }), { status: 400 });
  };

  return { fetchImpl, calls, store };
}

function makeTestEnv() {
  return {
    ANTIGRAVITY_LS_ADDRESS: 'localhost:55555',
    ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token',
    ANTIGRAVITY_PROJECT_ID: 'proj-default',
  };
}

function makeTempStorePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contextuate-conv-test-'));
  return path.join(dir, 'confirm.json');
}

test('conversation subcommand is registered on agy CLI', () => {
  assert.equal(AGY_SUBCOMMANDS.has('conversation'), true);
  const parsed = parseAgyArgs(['conversation', 'find', 'Deploy Pipeline', '--all', '--json']);
  assert.equal(parsed.action, 'conversation');
  assert.equal(parsed.subaction, 'find');
  assert.equal(parsed.query, 'Deploy Pipeline');
  assert.equal(parsed.all, true);
  assert.equal(parsed.json, true);
});

test('parseAgyModelsOutput and resolveModelSpec handle model + thinking resolution and default', () => {
  const catalog = parseAgyModelsOutput(SAMPLE_MODELS_RAW);
  assert.equal(catalog.length, 7);
  assert.equal(catalog[0].id, 'gemini-4-neon-high');
  assert.equal(catalog[0].thinking, 'high');
  assert.equal(catalog[0].baseId, 'gemini-4-neon');

  // Non-TTY agy models output uses a single tab separator
  const tabbed = parseAgyModelsOutput('gemini-4-neon-medium\tGemini 4 Neon (Medium)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n');
  assert.equal(tabbed.length, 2);
  assert.equal(tabbed[0].id, 'gemini-4-neon-medium');
  assert.equal(tabbed[0].thinking, 'medium');

  assert.equal(resolveDefaultModel({ models: catalog, env: {} }), 'gemini-4-neon-medium');
  assert.equal(
    resolveDefaultModel({ models: catalog, env: { AGY_DEFAULT_MODEL: 'gemini-4-carbon-high' } }),
    'gemini-4-carbon-high',
  );
  assert.equal(resolveModelSpec('neon', 'high', { models: catalog }), 'gemini-4-neon-high');
  assert.equal(resolveModelSpec('gemini-4-neon-medium', 'xhigh', { models: catalog }), 'gemini-4-neon-xhigh');
  assert.equal(resolveModelSpec('opus', 'high', { models: catalog }), 'claude-opus-5-5-high');
  assert.throws(() => resolveModelSpec('nonexistent-model', 'high', { models: catalog }), /Could not resolve model/);
});

test('find matches UUID directly and ranks name queries by score then recency', async () => {
  const { fetchImpl, calls } = makeMockService();
  const confirmStorePath = makeTempStorePath();
  const env = makeTestEnv();

  assert.equal(isUuid('11111111-1111-4111-8111-111111111111'), true);
  assert.equal(isUuid('Deploy Pipeline'), false);

  const byUuid = await runConversation({
    ...parseConversationArgs(['find', '11111111-1111-4111-8111-111111111111', '--quiet']),
    fetchImpl,
    env,
    confirmStorePath,
  });
  assert.equal(byUuid.ok, true);
  assert.equal(byUuid.directUuid, true);
  assert.equal(byUuid.conversationId, '11111111-1111-4111-8111-111111111111');
  assert.match(byUuid.confirmToken, /^del-[0-9a-f]{12}$/);
  assert.equal(calls[0].method, 'GetConversation');

  // Same exact title -> picks most recently updated (22222222...)
  const byName = await runConversation({
    ...parseConversationArgs(['find', 'Deploy Pipeline Fix', '--quiet']),
    fetchImpl,
    env,
    confirmStorePath,
  });
  assert.equal(byName.ok, true);
  assert.equal(byName.conversationId, '22222222-2222-4222-8222-222222222222');
  assert.equal(byName.matches.length, 1);

  const byNameAll = await runConversation({
    ...parseConversationArgs(['find', 'Deploy Pipeline', '--all', '--quiet']),
    fetchImpl,
    env,
    confirmStorePath,
  });
  assert.equal(byNameAll.matches.length, 2);
});

test('create defaults to gemini-4-neon-medium and resolves --model + --thinking', async () => {
  const { fetchImpl, calls } = makeMockService();
  const env = makeTestEnv();
  const models = parseAgyModelsOutput(SAMPLE_MODELS_RAW);

  const def = await runConversation({
    ...parseConversationArgs(['create', '--title', 'Default Model Test', '--prompt', 'hello', '--quiet']),
    fetchImpl,
    env,
    models,
  });
  assert.equal(def.ok, true);
  assert.equal(calls[0].method, 'CreateConversation');
  assert.equal(calls[0].body.projectId, 'proj-default');
  assert.equal(calls[0].body.model, 'gemini-4-neon-medium');
  assert.deepEqual(calls[0].body.prompt, [{ text: 'hello' }]);

  const explicit = await runConversation({
    ...parseConversationArgs(['create', '--model', 'neon', '--thinking', 'high', '--title', 'High Test', '--quiet']),
    fetchImpl,
    env,
    models,
  });
  assert.equal(explicit.ok, true);
  assert.equal(calls[1].body.model, 'gemini-4-neon-high');
});

test('archive and unarchive update archived annotation via UUID or query', async () => {
  const { fetchImpl, calls } = makeMockService();
  const env = makeTestEnv();

  const archived = await runConversation({
    ...parseConversationArgs(['archive', '11111111-1111-4111-8111-111111111111', '--quiet']),
    fetchImpl,
    env,
  });
  assert.equal(archived.ok, true);
  assert.equal(archived.conversation.annotations.archived, true);
  const updateCall = calls.find((c) => c.method === 'UpdateConversation');
  assert.deepEqual(updateCall.body, {
    conversationId: '11111111-1111-4111-8111-111111111111',
    annotations: { archived: true },
  });

  const unarchived = await runConversation({
    ...parseConversationArgs(['unarchive', 'Old Archived Thread', '--quiet']),
    fetchImpl,
    env,
  });
  assert.equal(unarchived.ok, true);
  assert.equal(unarchived.conversation.id, '33333333-3333-4333-8333-333333333333');
  assert.equal(unarchived.conversation.annotations.archived, false);
});

test('delete requires valid single-use confirmToken bound to the resolved conversationId', async () => {
  const { fetchImpl, calls, store } = makeMockService();
  const confirmStorePath = makeTempStorePath();
  const env = makeTestEnv();

  // 1. Delete without --confirm refuses and issues a token
  const preview = await runConversation({
    ...parseConversationArgs(['delete', '11111111-1111-4111-8111-111111111111', '--quiet']),
    fetchImpl,
    env,
    confirmStorePath,
  });
  assert.equal(preview.ok, false);
  assert.equal(preview.deleted, false);
  assert.equal(preview.requiresConfirm, true);
  assert.match(preview.confirmToken, /^del-[0-9a-f]{12}$/);
  assert.equal(calls.some((c) => c.method === 'DeleteConversation'), false);

  // 2. Wrong conversationId with that token fails
  const wrongTarget = await runConversation({
    ...parseConversationArgs(['delete', '22222222-2222-4222-8222-222222222222', '--confirm', preview.confirmToken, '--quiet']),
    fetchImpl,
    env,
    confirmStorePath,
  });
  assert.equal(wrongTarget.ok, false);
  assert.equal(wrongTarget.deleted, false);
  assert.match(wrongTarget.error, /bound to conversation/);

  // 3. Correct conversationId + token succeeds and deletes
  const deleted = await runConversation({
    ...parseConversationArgs(['delete', '11111111-1111-4111-8111-111111111111', '--confirm', preview.confirmToken, '--quiet']),
    fetchImpl,
    env,
    confirmStorePath,
  });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.deleted, true);
  assert.equal(store.has('11111111-1111-4111-8111-111111111111'), false);

  // 4. Token cannot be reused
  const replay = consumeConfirmToken(
    preview.confirmToken,
    { conversationId: '11111111-1111-4111-8111-111111111111', lsAddress: env.ANTIGRAVITY_LS_ADDRESS },
    { storePath: confirmStorePath },
  );
  assert.equal(replay.ok, false);

  // 5. Expired token is rejected
  const expired = issueConfirmToken(
    { conversationId: '22222222-2222-4222-8222-222222222222', lsAddress: env.ANTIGRAVITY_LS_ADDRESS },
    { storePath: confirmStorePath, now: 1000, ttlMs: 100 },
  );
  const expiredCheck = consumeConfirmToken(
    expired.token,
    { conversationId: '22222222-2222-4222-8222-222222222222', lsAddress: env.ANTIGRAVITY_LS_ADDRESS },
    { storePath: confirmStorePath, now: 2000 },
  );
  assert.equal(expiredCheck.ok, false);
});

test('copy creates a handoff conversation in target project via ConversationService', async () => {
  const { fetchImpl, calls } = makeMockService();
  const env = makeTestEnv();
  const models = parseAgyModelsOutput(SAMPLE_MODELS_RAW);

  const res = await runAgy('conversation', {
    ...parseConversationArgs([
      'copy',
      '11111111-1111-4111-8111-111111111111',
      '--to-project',
      'proj-target',
      '--model',
      'neon',
      '--thinking',
      'medium',
      '--quiet',
    ]),
    fetchImpl,
    env,
    models,
  });
  assert.equal(res.ok, true);
  assert.equal(res.sourceConversationId, '11111111-1111-4111-8111-111111111111');
  const createCall = calls.find((c) => c.method === 'CreateConversation');
  assert.equal(createCall.body.projectId, 'proj-target');
  assert.equal(createCall.body.model, 'gemini-4-neon-medium');
  assert.equal(createCall.body.title, 'Copy of Deploy Pipeline Fix');
  assert.match(createCall.body.prompt[0].text, /11111111-1111-4111-8111-111111111111/);
  assert.match(createCall.body.prompt[0].text, /artifacts: brain\/11111111-1111-4111-8111-111111111111/);

  // Custom --prompt still preserves source UUID + artifact path
  const customRes = await runAgy('conversation', {
    ...parseConversationArgs([
      'copy',
      '11111111-1111-4111-8111-111111111111',
      '--to-project',
      'proj-target',
      '--prompt',
      'Pick up step 3',
      '--quiet',
    ]),
    fetchImpl,
    env: { ...env, ANTIGRAVITY_APP_DATA_DIR: '/tmp/agy-data' },
    models,
  });
  assert.equal(customRes.ok, true);
  const createCalls = calls.filter((c) => c.method === 'CreateConversation');
  const customText = createCalls[1].body.prompt[0].text;
  assert.equal(createCalls[1].body.model, 'gemini-4-neon-medium');
  assert.match(customText, /id: 11111111-1111-4111-8111-111111111111/);
  assert.match(customText, /artifacts: \/tmp\/agy-data\/brain\/11111111-1111-4111-8111-111111111111/);
  assert.match(customText, /Pick up step 3/);
});

test('normalizeLoopbackAddress rewrites localhost on win32 and callConversationService attaches timeout signal', async () => {
  assert.equal(normalizeLoopbackAddress('localhost:54321', 'win32'), '127.0.0.1:54321');
  assert.equal(normalizeLoopbackAddress('localhost', 'win32'), '127.0.0.1');
  assert.equal(normalizeLoopbackAddress('127.0.0.1:54321', 'win32'), '127.0.0.1:54321');
  assert.equal(normalizeLoopbackAddress('localhost:54321', 'linux'), 'localhost:54321');

  const { fetchImpl, calls } = makeMockService();
  await runConversation({
    ...parseConversationArgs(['list', '--quiet']),
    fetchImpl,
    env: makeTestEnv(),
    platform: 'win32',
    timeoutMs: 2500,
  });
  assert.equal(calls[0].url, 'http://127.0.0.1:55555/product.v1.ConversationService/ListConversations');
  assert.ok(calls[0].signal instanceof AbortSignal);
});
