import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AGY_SUBCOMMANDS, parseAgyArgs, runAgy } from '../cli/agy.mjs';
import {
  buildProvenanceHeader,
  consumeConfirmToken,
  formatConversationLink,
  formatConversationUrl,
  isUuid,
  issueConfirmToken,
  listProjects,
  normalizeLoopbackAddress,
  parseAgyModelsOutput,
  parseConversationArgs,
  resolveDefaultModel,
  resolveModelSpec,
  resolveProjectSpec,
  runConversation,
} from '../cli/agy-conversation.mjs';

const SAMPLE_MODELS_RAW = `
\r⠋ Fetching available models...
gemini-4-neon-high             Gemini 4 Neon (High)
gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)
gemini-4-neon-medium           Gemini 4 Neon (Medium)
gemini-4-neon-low              Gemini 4 Neon (Low)
gemini-4-carbon-high           Gemini 4 Carbon (High)
gemini-helium-high             Gemini Helium (High)
gemini-helium-xhigh            Gemini Helium (XHigh)
gemini-helium-medium           Gemini Helium (Medium)
gemini-helium-low              Gemini Helium (Low)
gemini-4-hydrogen-low          Gemini 4 Hydrogen (Low)
gemini-pro-orchestrator-neon   Orchestrator (Neon)
gemini-pro-orchestrator        Orchestrator (Carbon)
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
    ANTIGRAVITY_PROJECTS_DIR: path.join(os.tmpdir(), 'contextuate-nonexistent-projects-dir'),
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
  assert.equal(catalog.length, 13);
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
  assert.equal(resolveModelSpec('neon', '', { models: catalog }), 'gemini-4-neon-medium');
  assert.equal(resolveModelSpec('neon', 'high', { models: catalog }), 'gemini-4-neon-high');
  assert.equal(resolveModelSpec('gemini-4-neon-medium', 'xhigh', { models: catalog }), 'gemini-4-neon-xhigh');
  assert.equal(resolveModelSpec('helium', '', { models: catalog }), 'gemini-helium-high');
  assert.equal(resolveModelSpec('helium', 'medium', { models: catalog }), 'gemini-helium-medium');
  assert.equal(resolveModelSpec('gemini-4-helium-high', '', { models: catalog }), 'gemini-helium-high');
  assert.equal(resolveModelSpec('gemini-4-helium', 'xhigh', { models: catalog }), 'gemini-helium-xhigh');
  assert.equal(resolveModelSpec('orchestrator', '', { models: catalog }), 'gemini-pro-orchestrator-neon');
  assert.equal(resolveModelSpec('', 'high', { models: catalog }), 'gemini-4-neon-high');
  assert.equal(resolveModelSpec('gemini-4-neon-medium', 'high', { models: [] }), 'gemini-4-neon-high');
  assert.equal(resolveModelSpec('gemini-pro-orchestrator-neon', 'medium', { models: [] }), 'gemini-pro-orchestrator-neon');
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
  const expectedCopyArtifactDir = path.join('/tmp/agy-data', 'brain', '11111111-1111-4111-8111-111111111111');
  assert.match(customText, /id: 11111111-1111-4111-8111-111111111111/);
  assert.ok(customText.includes(`artifacts: ${expectedCopyArtifactDir}`));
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

test('create, copy, get, and find return clickable conversation:// markdown links, project metadata, and source provenance', async () => {
  const { fetchImpl, calls } = makeMockService();
  const env = {
    ...makeTestEnv(),
    ANTIGRAVITY_CONVERSATION_ID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    ANTIGRAVITY_APP_DATA_DIR: '/tmp/agy-data',
  };
  const models = parseAgyModelsOutput(SAMPLE_MODELS_RAW);
  const confirmStorePath = makeTempStorePath();

  // Markdown link helper escapes brackets in title
  assert.equal(formatConversationUrl('abc-123'), 'conversation://abc-123');
  assert.equal(
    formatConversationLink({ id: 'abc-123', annotations: { title: '[UI] TopBar Fix' } }),
    '[\\[UI\\] TopBar Fix](conversation://abc-123)',
  );

  // 1. create with prompt automatically prepends originating session + project provenance
  const created = await runConversation({
    ...parseConversationArgs(['create', '--title', 'Follow-up Audit', '--prompt', 'Audit mobile header', '--quiet']),
    fetchImpl,
    env,
    models,
  });
  assert.equal(created.ok, true);
  assert.equal(created.conversationId, '99999999-9999-4999-8999-000000000001');
  assert.equal(created.projectId, 'proj-default');
  assert.equal(created.model, 'gemini-4-neon-medium');
  assert.equal(created.url, 'conversation://99999999-9999-4999-8999-000000000001');
  assert.equal(created.markdownLink, '[Follow-up Audit](conversation://99999999-9999-4999-8999-000000000001)');
  assert.match(created.hint, /markdownLink/i);
  assert.equal(created.source.conversationId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.equal(created.source.projectId, 'proj-default');
  assert.equal(created.source.url, 'conversation://aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  const expectedSourceArtifactDir = path.join('/tmp/agy-data', 'brain', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.equal(created.source.artifactDir, expectedSourceArtifactDir);

  const promptSent = calls[0].body.prompt[0].text;
  assert.match(promptSent, /^\[Spawned from conversation aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/);
  assert.match(promptSent, /project: proj-default/);
  assert.match(promptSent, /link: conversation:\/\/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/);
  assert.ok(promptSent.includes(`artifacts: ${expectedSourceArtifactDir}`));
  assert.match(promptSent, /Audit mobile header$/);

  // 2. create with --no-provenance omits provenance header
  await runConversation({
    ...parseConversationArgs(['create', '--title', 'Raw Prompt', '--prompt', 'Just do it', '--no-provenance', '--quiet']),
    fetchImpl,
    env,
    models,
  });
  assert.deepEqual(calls[1].body.prompt, [{ text: 'Just do it' }]);

  // 3. create without --prompt leaves conversation idle (no prompt injected)
  await runConversation({
    ...parseConversationArgs(['create', '--title', 'Idle Thread', '--quiet']),
    fetchImpl,
    env,
    models,
  });
  assert.equal(calls[2].body.prompt, undefined);

  // 4. get and find return url, markdownLink, and projectId
  const got = await runConversation({
    ...parseConversationArgs(['get', '11111111-1111-4111-8111-111111111111', '--quiet']),
    fetchImpl,
    env,
  });
  assert.equal(got.ok, true);
  assert.equal(got.projectId, 'proj-a');
  assert.equal(got.url, 'conversation://11111111-1111-4111-8111-111111111111');
  assert.equal(got.markdownLink, '[Deploy Pipeline Fix](conversation://11111111-1111-4111-8111-111111111111)');

  const found = await runConversation({
    ...parseConversationArgs(['find', '11111111-1111-4111-8111-111111111111', '--quiet']),
    fetchImpl,
    env,
    confirmStorePath,
  });
  assert.equal(found.projectId, 'proj-a');
  assert.equal(found.url, 'conversation://11111111-1111-4111-8111-111111111111');
  assert.equal(found.markdownLink, '[Deploy Pipeline Fix](conversation://11111111-1111-4111-8111-111111111111)');

  // 5. copy returns markdownLink, source metadata, and embeds source project + conversation:// link in prompt
  const copied = await runConversation({
    ...parseConversationArgs(['copy', '11111111-1111-4111-8111-111111111111', '--to-project', 'proj-target', '--quiet']),
    fetchImpl,
    env,
    models,
  });
  assert.equal(copied.ok, true);
  assert.equal(copied.projectId, 'proj-target');
  assert.equal(copied.model, 'gemini-4-neon-medium');
  assert.equal(copied.sourceProjectId, 'proj-a');
  assert.equal(copied.source.conversationId, '11111111-1111-4111-8111-111111111111');
  assert.equal(copied.source.projectId, 'proj-a');
  assert.equal(copied.markdownLink, `[Copy of Deploy Pipeline Fix](conversation://${copied.conversationId})`);
  assert.match(copied.hint, /markdownLink/i);
  const copyCall = calls.filter((c) => c.method === 'CreateConversation').at(-1);
  assert.match(copyCall.body.prompt[0].text, /project: proj-a/);
  assert.match(copyCall.body.prompt[0].text, /link: conversation:\/\/11111111-1111-4111-8111-111111111111/);

  // Direct provenance header formatting check
  assert.equal(
    buildProvenanceHeader({ conversationId: 'id-1', projectId: 'proj-1', env: {} }),
    '[Spawned from conversation id-1 (project: proj-1; link: conversation://id-1; artifacts: brain/id-1)]',
  );
});

test('listProjects, resolveProjectSpec, and projects subcommand resolve names, folders, and UUIDs', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'contextuate-projects-test-'));
  const projectsDir = path.join(tmpRoot, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });

  const alphaId = 'aaaa1111-1111-4111-8111-111111111111';
  const betaId = 'bbbb2222-2222-4222-8222-222222222222';
  const sidecarId = 'cccc3333-3333-4333-8333-333333333333';

  fs.writeFileSync(
    path.join(projectsDir, `${alphaId}.json`),
    JSON.stringify({
      id: alphaId,
      name: 'Alpha App',
      projectResources: {
        resources: [
          { gitFolder: { folderUri: 'file:///workspace/alpha-app', defaultBranch: 'main' } },
          { folderUri: 'file:///workspace/shared-hub' },
        ],
      },
    }),
  );
  fs.writeFileSync(
    path.join(projectsDir, `${betaId}.json`),
    JSON.stringify({
      id: betaId,
      name: 'Beta Tools',
      projectResources: {
        resources: [{ gitFolder: { folderUri: 'file:///workspace/beta-tools' } }],
      },
    }),
  );
  fs.writeFileSync(
    path.join(projectsDir, `${sidecarId}.json`),
    JSON.stringify({
      id: sidecarId,
      name: 'swarm/board',
      sidecar: { sidecarId: 'swarm/board' },
    }),
  );

  // Sidecars excluded by default, included with includeSidecar
  const defaultList = listProjects({ projectsDir });
  assert.equal(defaultList.length, 2);
  assert.deepEqual(
    defaultList.map((p) => p.name),
    ['Alpha App', 'Beta Tools'],
  );
  assert.equal(defaultList[0].primaryFolder, '/workspace/alpha-app');
  assert.equal(listProjects({ projectsDir, includeSidecar: true }).length, 3);

  // Resolution by exact name, folder basename, path, prefix, and UUID
  assert.equal(resolveProjectSpec('alpha app', { projectsDir }).id, alphaId);
  assert.equal(resolveProjectSpec('alpha-app', { projectsDir }).id, alphaId);
  assert.equal(resolveProjectSpec('/workspace/beta-tools', { projectsDir }).id, betaId);
  assert.equal(resolveProjectSpec('beta', { projectsDir }).id, betaId);
  assert.equal(resolveProjectSpec(alphaId, { projectsDir }).name, 'Alpha App');
  assert.throws(() => resolveProjectSpec('does-not-exist', { projectsDir }), /Could not resolve project/);

  // Ambiguous match throws clearly
  const dupProjects = [
    { id: alphaId, name: 'Demo One', folders: ['/workspace/demo-one'], primaryFolder: '/workspace/demo-one' },
    { id: betaId, name: 'Demo Two', folders: ['/workspace/demo-two'], primaryFolder: '/workspace/demo-two' },
  ];
  assert.throws(() => resolveProjectSpec('demo', { projects: dupProjects }), /Ambiguous project/);

  // projects subcommand marks current project and filters by query
  const env = { ...makeTestEnv(), ANTIGRAVITY_PROJECT_ID: alphaId, ANTIGRAVITY_PROJECTS_DIR: projectsDir };
  const allRes = await runConversation({
    ...parseConversationArgs(['projects', '--quiet']),
    env,
  });
  assert.equal(allRes.ok, true);
  assert.equal(allRes.count, 2);
  assert.equal(allRes.projects.find((p) => p.id === alphaId).isCurrent, true);
  assert.equal(allRes.projects.find((p) => p.id === betaId).isCurrent, false);

  const filteredRes = await runConversation({
    ...parseConversationArgs(['projects', 'beta', '--quiet']),
    env,
  });
  assert.equal(filteredRes.count, 1);
  assert.equal(filteredRes.projects[0].id, betaId);

  // create, list, and copy resolve --project / --to-project by human name
  const { fetchImpl, calls } = makeMockService([
    {
      id: '11111111-1111-4111-8111-111111111111',
      metadata: { projectId: alphaId, createTime: '2026-12-01T10:00:00Z', tags: [] },
      annotations: { title: 'Alpha Thread', archived: false },
      state: { summary: 'Alpha summary', runState: 'RUN_STATE_IDLE' },
    },
  ]);
  const models = parseAgyModelsOutput(SAMPLE_MODELS_RAW);

  const created = await runConversation({
    ...parseConversationArgs(['create', '--title', 'New Beta Session', '--project', 'Beta Tools', '--quiet']),
    fetchImpl,
    env,
    models,
  });
  assert.equal(created.projectId, betaId);
  assert.equal(created.projectName, 'Beta Tools');
  assert.equal(calls.at(-1).body.projectId, betaId);

  const listed = await runConversation({
    ...parseConversationArgs(['list', '--project', 'alpha-app', '--quiet']),
    fetchImpl,
    env,
  });
  assert.equal(listed.count, 1);
  assert.equal(calls.at(-1).body.projectId, alphaId);

  const copied = await runConversation({
    ...parseConversationArgs(['copy', 'Alpha Thread', '--to-project', 'beta-tools', '--quiet']),
    fetchImpl,
    env,
    models,
  });
  assert.equal(copied.projectId, betaId);
  assert.equal(copied.projectName, 'Beta Tools');
});
