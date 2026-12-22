#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAgyBin } from './agy.mjs';
import {
  cleanSuccessorTitle,
  formatStampedTitle,
  normalizeStampMode,
} from './conversation-titles.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_PREFIX_RE = /^[0-9a-f][0-9a-f-]{5,34}$/i;
const THINKING_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;
const THINKING_LABEL_RE = /\((low|medium|high|xhigh|max)\)\s*$/i;
const ANSI_ESCAPE_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]|\r/g;
const CONFIRM_TTL_MS = 5 * 60 * 1000;
const MAX_CONFIRM_ENTRIES = 64;
const LINK_DISPLAY_HINT =
  'Share the Link (markdownLink) in your reply so the user can jump straight to the session and watch live progress.';

export function parseAgyModelsOutput(rawText) {
  const cleaned = String(rawText || '').replace(ANSI_ESCAPE_RE, '');
  const models = [];
  for (const line of cleaned.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Fetching')) continue;
    const match = trimmed.match(/^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/i);
    if (!match) continue;
    const id = match[1].trim();
    const label = match[2].trim();
    const suffixMatch = id.match(THINKING_SUFFIX_RE);
    const labelMatch = label.match(THINKING_LABEL_RE);
    const thinking = (suffixMatch?.[1] || labelMatch?.[1] || '').toLowerCase() || null;
    const baseId = suffixMatch ? id.slice(0, -suffixMatch[0].length) : id;
    models.push({ id, label, baseId, thinking });
  }
  return models;
}

export function listAvailableModels({ agyBin = 'agy', env = process.env, execImpl = execFileSync } = {}) {
  let bin = agyBin;
  if (execImpl === execFileSync && (!bin || bin === 'agy')) {
    try {
      bin = resolveAgyBin({ explicit: bin && bin !== 'agy' ? bin : '', env });
    } catch {
      bin = agyBin || 'agy';
    }
  }
  const out = execImpl(bin, ['models'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 10000,
    env,
  });
  return parseAgyModelsOutput(out);
}

export function resolveDefaultModel({ models = null, agyBin = 'agy', env = process.env, execImpl = execFileSync } = {}) {
  const envDefault = (env.AGY_DEFAULT_MODEL || '').trim();
  if (envDefault) return envDefault;

  let catalog = models;
  if (!catalog) {
    try {
      catalog = listAvailableModels({ agyBin, env, execImpl });
    } catch {
      catalog = [];
    }
  }

  const exactNeonMedium = catalog.find((m) => m.id.toLowerCase() === 'gemini-4-neon-medium');
  if (exactNeonMedium) return exactNeonMedium.id;

  const anyNeonMedium = catalog.find(
    (m) => m.id.toLowerCase().includes('neon') && m.thinking === 'medium',
  );
  if (anyNeonMedium) return anyNeonMedium.id;

  const anyHeliumHigh = catalog.find(
    (m) => m.id.toLowerCase().includes('helium') && m.thinking === 'high',
  );
  if (anyHeliumHigh) return anyHeliumHigh.id;

  const anySafeGeminiMedium = catalog.find(
    (m) =>
      m.id.toLowerCase().startsWith('gemini-') &&
      !/carbon|orchestrator/i.test(m.id) &&
      m.thinking === 'medium',
  );
  if (anySafeGeminiMedium) return anySafeGeminiMedium.id;

  return 'gemini-4-neon-medium';
}

function normalizeModelQuery(rawModel) {
  return String(rawModel || '')
    .trim()
    .replace(/\bgemini-4-helium\b/gi, 'gemini-helium')
    .replace(/\bgemini\s+4\s+helium\b/gi, 'gemini helium');
}

function defaultThinkingForModel(idOrQuery) {
  return /helium/i.test(String(idOrQuery || '')) ? 'high' : 'medium';
}

export function resolveModelSpec(modelInput, thinkingInput = '', { models = null, agyBin = 'agy', env = process.env, execImpl = execFileSync } = {}) {
  const rawModel = normalizeModelQuery(modelInput);
  const rawThinking = String(thinkingInput || '').trim().toLowerCase();
  if (!rawModel && !rawThinking) return '';

  const tierAliases = new Set(['flash_lite', 'flash', 'pro']);
  if (!rawThinking && tierAliases.has(rawModel.toLowerCase())) {
    return rawModel.toLowerCase();
  }

  let catalog = models;
  if (!catalog) {
    try {
      catalog = listAvailableModels({ agyBin, env, execImpl });
    } catch {
      catalog = [];
    }
  }

  if (!catalog.length) {
    if (!rawModel) return '';
    if (/orchestrator/i.test(rawModel)) return rawModel;
    if (rawThinking) {
      if (THINKING_SUFFIX_RE.test(rawModel)) {
        return rawModel.replace(THINKING_SUFFIX_RE, `-${rawThinking}`);
      }
      return `${rawModel}-${rawThinking}`;
    }
    return rawModel;
  }

  const qModel = rawModel.toLowerCase();
  // 1. Exact ID match (if no conflicting --thinking override)
  const exact = catalog.find((m) => m.id.toLowerCase() === qModel);
  if (exact && (!rawThinking || exact.thinking === rawThinking)) {
    return exact.id;
  }

  // 2. If exact ID matched but caller supplied a different --thinking, swap baseId + thinking
  if (exact && rawThinking) {
    const exactBase = String(exact.baseId || '').toLowerCase();
    const swapped = catalog.find(
      (m) => String(m.baseId || '').toLowerCase() === exactBase && m.thinking === rawThinking,
    );
    if (swapped) return swapped.id;
  }

  // 3. Match by baseId, substring of id, or substring of label + optional thinking filter
  const candidates = catalog.filter((m) => {
    const idLower = String(m.id || '').toLowerCase();
    const baseLower = String(m.baseId || '').toLowerCase();
    const labelLower = String(m.label || '').toLowerCase();
    const modelOk =
      !qModel ||
      idLower === qModel ||
      baseLower === qModel ||
      idLower.includes(qModel) ||
      labelLower.includes(qModel);
    const thinkingOk = !rawThinking || m.thinking === rawThinking;
    return modelOk && thinkingOk;
  });

  if (candidates.length === 1) return candidates[0].id;
  if (candidates.length > 1) {
    const baseExactMatches = candidates.filter((m) => String(m.baseId || '').toLowerCase() === qModel);
    const pool = baseExactMatches.length ? baseExactMatches : candidates;
    // Bare "orchestrator" query: prefer Neon planner over Carbon to avoid accidental Carbon burn.
    if (pool.every((m) => /orchestrator/i.test(m.id))) {
      const neonOrch = pool.find((m) => /neon/i.test(m.id));
      if (neonOrch) return neonOrch.id;
    }
    // Thinking-only query (no model specified): prefer Neon deterministically over catalog order.
    if (!qModel) {
      const neonMatch = pool.find((m) => /neon/i.test(m.id));
      if (neonMatch) return neonMatch.id;
    }
    if (!rawThinking) {
      const preferred = pool.filter(
        (m) => m.thinking === defaultThinkingForModel(m.baseId || qModel),
      );
      if (preferred.length) {
        preferred.sort((a, b) => a.id.length - b.id.length);
        return preferred[0].id;
      }
    }
    pool.sort((a, b) => a.id.length - b.id.length);
    return pool[0].id;
  }

  const available = catalog.map((m) => m.id).join(', ');
  throw new Error(
    `Could not resolve model "${rawModel}"${rawThinking ? ` with thinking "${rawThinking}"` : ''}. ` +
      `Available models: ${available}`,
  );
}

export function isUuid(value) {
  return UUID_RE.test(String(value || '').trim());
}

function uriToFsPath(uri) {
  const raw = String(uri || '').trim();
  if (!raw) return '';
  if (!/^file:\/\//i.test(raw)) return raw;
  try {
    return fileURLToPath(raw);
  } catch {
    return raw.replace(/^file:\/\//i, '');
  }
}

export function defaultProjectsDir({ homeDir = os.homedir(), env = process.env } = {}) {
  const explicit = (env.ANTIGRAVITY_PROJECTS_DIR || '').trim();
  if (explicit) return explicit;
  return path.join(homeDir, '.gemini', 'config', 'projects');
}

function extractProjectFolders(data) {
  const resources = data?.projectResources?.resources;
  if (!Array.isArray(resources)) return [];
  const folders = [];
  const seen = new Set();
  for (const res of resources) {
    const uri = res?.gitFolder?.folderUri || res?.localFolder?.folderUri || res?.folderUri || '';
    const fsPath = uriToFsPath(uri);
    if (fsPath && !seen.has(fsPath)) {
      seen.add(fsPath);
      folders.push(fsPath);
    }
  }
  return folders;
}

export function listProjects({
  projectsDir = '',
  appDataDir = '',
  homeDir = os.homedir(),
  env = process.env,
  includeSidecar = false,
} = {}) {
  const byId = new Map();
  const dir = projectsDir || defaultProjectsDir({ homeDir, env });

  if (dir && fs.existsSync(dir)) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      entries = [];
    }
    for (const file of entries) {
      if (!file.endsWith('.json')) continue;
      const fullPath = path.join(dir, file);
      try {
        const data = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        const id = String(data?.id || file.slice(0, -5)).trim();
        if (!id) continue;
        const isSidecar = Boolean(data?.sidecar);
        if (isSidecar && !includeSidecar) continue;
        const folders = extractProjectFolders(data);
        byId.set(id, {
          id,
          name: String(data?.name || id).trim(),
          folders,
          primaryFolder: folders[0] || null,
          isSidecar,
          isWorkspaceOnly: Boolean(data?.isWorkspaceOnly),
          source: 'config',
        });
      } catch {
        // Ignore malformed project JSON files
      }
    }
  }

  // Secondary fallback: legacy/CLI cache/projects.json ({ "/path/to/repo": "<uuid>" })
  const explicitDirSet = Boolean(projectsDir || (env.ANTIGRAVITY_PROJECTS_DIR || '').trim());
  if (!explicitDirSet) {
    const cacheDirs = [];
    const activeAppData = (appDataDir || env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
    if (activeAppData) cacheDirs.push(activeAppData);
    cacheDirs.push(path.join(homeDir, '.gemini', 'antigravity-cli'));
    cacheDirs.push(path.join(homeDir, '.gemini', 'antigravity'));
    const seenCache = new Set();

    for (const baseDir of cacheDirs) {
      const cacheFile = path.join(baseDir, 'cache', 'projects.json');
      if (seenCache.has(cacheFile) || !fs.existsSync(cacheFile)) continue;
      seenCache.add(cacheFile);
      try {
        const map = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
        for (const [folderPath, rawId] of Object.entries(map)) {
          const id = String(rawId || '').trim();
          const cleanPath = String(folderPath || '').trim();
          if (!id || byId.has(id)) continue;
          const baseName = path.basename(cleanPath) || id;
          byId.set(id, {
            id,
            name: baseName,
            folders: cleanPath ? [cleanPath] : [],
            primaryFolder: cleanPath || null,
            isSidecar: false,
            isWorkspaceOnly: false,
            source: 'cache',
          });
        }
      } catch {
        // Ignore unreadable cache files
      }
    }
  }

  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

export function scoreProjectMatch(project, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return { score: 0, matchType: 'none' };

  const id = String(project.id || '').toLowerCase();
  const name = String(project.name || '').toLowerCase();
  const folders = Array.isArray(project.folders) ? project.folders : [];
  const primary = String(project.primaryFolder || folders[0] || '').replace(/[\\/]+$/, '');
  const primaryLower = primary.toLowerCase();
  const primaryBase = primary ? path.basename(primary).toLowerCase() : '';
  const qNorm = q.replace(/[\\/]+$/, '');

  if (id === q) return { score: 100, matchType: 'exact-id' };
  if (name === q) return { score: 95, matchType: 'exact-name' };
  if (primaryLower && primaryLower === qNorm) return { score: 92, matchType: 'exact-primary-path' };
  if (primaryBase && primaryBase === qNorm) return { score: 90, matchType: 'exact-primary-folder' };

  for (const f of folders) {
    const clean = String(f || '').replace(/[\\/]+$/, '');
    if (!clean) continue;
    if (clean.toLowerCase() === qNorm) return { score: 86, matchType: 'exact-folder-path' };
    if (path.basename(clean).toLowerCase() === qNorm) return { score: 84, matchType: 'exact-folder-name' };
  }

  if (name.startsWith(q)) return { score: 78, matchType: 'prefix-name' };
  if (primaryBase && primaryBase.startsWith(qNorm)) return { score: 75, matchType: 'prefix-primary-folder' };
  if (name.includes(q)) return { score: 68, matchType: 'substring-name' };
  if (primaryBase && primaryBase.includes(qNorm)) return { score: 65, matchType: 'substring-primary-folder' };
  if (HEX_PREFIX_RE.test(q) && id.startsWith(q)) return { score: 62, matchType: 'id-prefix' };

  for (const f of folders) {
    const base = path.basename(String(f || '').replace(/[\\/]+$/, '')).toLowerCase();
    if (base && base.includes(qNorm)) return { score: 60, matchType: 'substring-folder-name' };
  }

  return { score: 0, matchType: 'none' };
}

export function resolveProjectSpec(
  projectInput,
  { projects = null, projectsDir = '', appDataDir = '', homeDir = os.homedir(), env = process.env } = {},
) {
  const raw = String(projectInput || '').trim();
  if (!raw) return { id: '', name: null, project: null, matched: false };

  const catalog = Array.isArray(projects)
    ? projects
    : listProjects({ projectsDir, appDataDir, homeDir, env });

  if (isUuid(raw)) {
    const known = catalog.find((p) => p.id.toLowerCase() === raw.toLowerCase()) || null;
    return { id: known ? known.id : raw, name: known?.name || null, project: known, matched: Boolean(known) };
  }

  if (!catalog.length) {
    return { id: raw, name: null, project: null, matched: false };
  }

  const scored = catalog
    .map((project) => ({ project, ...scoreProjectMatch(project, raw) }))
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || a.project.name.localeCompare(b.project.name));

  if (!scored.length) {
    const available = catalog.map((p) => `${p.name} (${p.id})`).join(', ');
    throw new Error(
      `Could not resolve project "${raw}". Available projects: ${available}. ` +
        'Run "contextuate agy conversation projects" to list all projects.',
    );
  }

  const topScore = scored[0].score;
  const tied = scored.filter((m) => m.score === topScore);
  if (tied.length > 1) {
    const candidates = tied.map((m) => `${m.project.name} (${m.project.id})`).join(', ');
    throw new Error(
      `Ambiguous project "${raw}" matched multiple projects: ${candidates}. Pass the full project name or UUID.`,
    );
  }

  const best = scored[0].project;
  return { id: best.id, name: best.name, project: best, matched: true, matchType: scored[0].matchType };
}

export function defaultConfirmStorePath({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  const explicit = (env.AGY_CONFIRM_STORE || '').trim();
  if (explicit) return explicit;
  if (platform === 'win32') {
    const base = (env.LOCALAPPDATA || '').trim() || path.join(homeDir, 'AppData', 'Local');
    return path.join(base, 'antigravity', 'cache', 'conversation-confirm.json');
  }
  const cacheRoot = (env.XDG_CACHE_HOME || '').trim() || path.join(homeDir, '.cache');
  return path.join(cacheRoot, 'antigravity', 'conversation-confirm.json');
}

function readConfirmStore(storePath, now = Date.now()) {
  if (!fs.existsSync(storePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry) => entry && typeof entry.token === 'string' && Number(entry.expiresAt) > now);
  } catch {
    return [];
  }
}

function writeConfirmStore(storePath, entries) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const trimmed = entries.slice(-MAX_CONFIRM_ENTRIES);
  fs.writeFileSync(storePath, JSON.stringify(trimmed, null, 2) + '\n', { mode: 0o600 });
}

export function issueConfirmToken(
  { conversationId, title = '', lsAddress = '' },
  { storePath, now = Date.now(), ttlMs = CONFIRM_TTL_MS } = {},
) {
  const resolvedStore = storePath || defaultConfirmStorePath();
  const entries = readConfirmStore(resolvedStore, now);
  const token = `del-${crypto.randomBytes(6).toString('hex')}`;
  const entry = {
    token,
    conversationId,
    title,
    lsAddress,
    createdAt: now,
    expiresAt: now + ttlMs,
  };
  entries.push(entry);
  writeConfirmStore(resolvedStore, entries);
  return entry;
}

export function consumeConfirmToken(
  token,
  { conversationId, lsAddress = '' },
  { storePath, now = Date.now() } = {},
) {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) {
    return { ok: false, reason: 'Confirmation token is required.' };
  }
  const resolvedStore = storePath || defaultConfirmStorePath();
  const entries = readConfirmStore(resolvedStore, now);
  const idx = entries.findIndex((e) => e.token === cleanToken);
  if (idx === -1) {
    return {
      ok: false,
      reason: 'Confirmation token is invalid or expired. Run "find" or "delete" without --confirm to issue a fresh token.',
    };
  }
  const match = entries[idx];
  if (match.conversationId !== conversationId) {
    return {
      ok: false,
      reason: `Confirmation token is bound to conversation ${match.conversationId}, not ${conversationId}.`,
    };
  }
  if (match.lsAddress && lsAddress && match.lsAddress !== lsAddress) {
    return {
      ok: false,
      reason: 'Confirmation token was issued for a different Antigravity surface/server.',
    };
  }
  entries.splice(idx, 1);
  writeConfirmStore(resolvedStore, entries);
  return { ok: true, entry: match };
}

export function resolveServiceConfig(options = {}) {
  const env = options.env || process.env;
  const lsAddress = (options.lsAddress || env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = (options.csrfToken || env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddress || !csrfToken) {
    throw new Error(
      'ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN are required. ' +
        'Run this command from inside an active Antigravity session (or pass --ls-address and --csrf-token).',
    );
  }
  return {
    lsAddress,
    csrfToken,
    currentProjectId: (env.ANTIGRAVITY_PROJECT_ID || '').trim(),
    currentConversationId: (env.ANTIGRAVITY_CONVERSATION_ID || '').trim(),
  };
}

export function normalizeLoopbackAddress(lsAddress, platform = process.platform) {
  const trimmed = String(lsAddress || '').trim();
  if (platform !== 'win32' || !trimmed) return trimmed;
  return trimmed.replace(/^localhost(?=[:/]|$)/i, '127.0.0.1');
}

export async function callConversationService(method, body = {}, options = {}) {
  const { lsAddress, csrfToken } = resolveServiceConfig(options);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('Global fetch is unavailable; Node.js 18+ (26 LTS recommended) is required.');
  }

  const normalizedAddress = normalizeLoopbackAddress(lsAddress, options.platform);
  const timeoutMs = options.timeoutMs === undefined ? 30000 : Number(options.timeoutMs);
  const signal =
    options.signal ||
    (Number.isFinite(timeoutMs) && timeoutMs > 0 && typeof AbortSignal?.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined);

  const url = `http://${normalizedAddress}/product.v1.ConversationService/${method}`;
  const fetchOpts = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrfToken,
    },
    body: JSON.stringify(body),
  };
  if (signal) fetchOpts.signal = signal;

  const res = await fetchImpl(url, fetchOpts);

  const text = await res.text();
  let parsed = {};
  if (text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
  }

  if (!res.ok) {
    const detail = parsed?.message || parsed?.error || text.trim() || `HTTP ${res.status}`;
    throw new Error(`ConversationService.${method} failed (${res.status}): ${detail}`);
  }

  return parsed;
}

export function displayTitle(conv) {
  return (conv?.annotations?.title || conv?.state?.summary || '(untitled)').trim();
}

export function formatConversationUrl(conversationId) {
  const id = String(conversationId || '').trim();
  return id ? `conversation://${id}` : '';
}

function escapeMarkdownLinkLabel(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/([[\]])/g, '\\$1');
}

export function formatConversationLink(conv, fallbackTitle = '') {
  const id = String(conv?.id || '').trim();
  if (!id) return '';
  const rawTitle = (conv?.annotations?.title || fallbackTitle || conv?.state?.summary || id).trim();
  const label = escapeMarkdownLinkLabel(rawTitle) || id;
  return `[${label}](${formatConversationUrl(id)})`;
}

function buildArtifactDir(conversationId, env = process.env) {
  const appDataDir = (env?.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  return appDataDir ? path.join(appDataDir, 'brain', conversationId) : `brain/${conversationId}`;
}

export function buildSessionMetadata({ conversationId = '', projectId = '', title = '', env = process.env } = {}) {
  const id = String(conversationId || '').trim();
  const proj = String(projectId || '').trim();
  if (!id && !proj) return null;

  const meta = {
    conversationId: id || null,
    projectId: proj || null,
  };
  if (title) meta.title = title;
  if (id) {
    meta.url = formatConversationUrl(id);
    meta.markdownLink = formatConversationLink(
      { id, annotations: { title: title || `Session ${id.slice(0, 8)}` } },
      title || `Session ${id.slice(0, 8)}`,
    );
    meta.artifactDir = buildArtifactDir(id, env);
  }
  return meta;
}

export function buildProvenanceHeader({
  verb = 'Spawned from',
  conversationId = '',
  projectId = '',
  title = '',
  env = process.env,
} = {}) {
  const id = String(conversationId || '').trim();
  if (!id) return '';
  const details = [];
  if (title) {
    details.push(`id: ${id}`);
  }
  const proj = String(projectId || '').trim();
  if (proj) details.push(`project: ${proj}`);
  details.push(`link: ${formatConversationUrl(id)}`);
  details.push(`artifacts: ${buildArtifactDir(id, env)}`);

  const subject = title ? `conversation "${title}"` : `conversation ${id}`;
  return `[${verb} ${subject} (${details.join('; ')})]`;
}

function updateTimestamp(conv) {
  const raw = conv?.state?.updateTime || conv?.metadata?.createTime || '';
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? ts : 0;
}

export function scoreConversationMatch(conv, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return { score: 0, matchType: 'none' };

  const id = String(conv?.id || '').toLowerCase();
  const title = String(conv?.annotations?.title || '').trim().toLowerCase();
  const summary = String(conv?.state?.summary || '').trim().toLowerCase();
  const combined = `${title} ${summary}`.trim();

  if (id === q) return { score: 1000, matchType: 'uuid' };
  if (HEX_PREFIX_RE.test(q) && id.startsWith(q)) return { score: 450, matchType: 'uuid-prefix' };
  if (title && title === q) return { score: 500, matchType: 'exact-title' };
  if (title && title.startsWith(q)) return { score: 350, matchType: 'prefix-title' };
  if (title && title.includes(q)) return { score: 250, matchType: 'substring-title' };
  if (summary && summary.includes(q)) return { score: 180, matchType: 'substring-summary' };

  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && combined) {
    const matched = tokens.filter((t) => combined.includes(t)).length;
    if (matched === tokens.length) return { score: 140, matchType: 'all-tokens' };
    if (matched > 0) return { score: Math.round((60 * matched) / tokens.length), matchType: 'partial-tokens' };
  }

  return { score: 0, matchType: 'none' };
}

function isTimeoutError(err) {
  if (!err) return false;
  const name = String(err.name || '');
  const code = String(err.code || '');
  const msg = String(err.message || '');
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    code === 'ABORT_ERR' ||
    /timeout|timed out|aborted/i.test(msg)
  );
}

/**
 * Fast-path (< 5ms) local UUID-prefix resolution scanning Antigravity brain directories
 * and session-guard state before falling back to paginated ListConversations.
 * Detects ambiguity across sources and returns `{ uniqueId, candidates }`.
 */
export function resolveLocalUuidPrefix(prefix, options = {}) {
  const q = String(prefix || '').trim().toLowerCase();
  if (!q || !HEX_PREFIX_RE.test(q) || isUuid(q)) {
    return { uniqueId: null, candidates: [] };
  }

  const env = options.env || process.env;
  const homeDir = options.homeDir || env.HOME || env.USERPROFILE || os.homedir();
  const appDataDir = (options.appDataDir || env.ANTIGRAVITY_APP_DATA_DIR || '').trim();

  const brainDirs = Array.isArray(options.brainDirs)
    ? options.brainDirs
    : [
        ...(appDataDir ? [path.join(appDataDir, 'brain')] : []),
        path.join(homeDir, '.gemini', 'antigravity-cli', 'brain'),
        path.join(homeDir, '.gemini', 'antigravity', 'brain'),
        path.join(homeDir, '.gemini', 'antigravity-ide', 'brain'),
      ];

  const seenDirs = new Set();
  const matches = new Set();

  for (const dir of brainDirs) {
    if (!dir) continue;
    const resolved = path.resolve(dir);
    if (seenDirs.has(resolved)) continue;
    seenDirs.add(resolved);
    try {
      if (!fs.existsSync(resolved)) continue;
      for (const entry of fs.readdirSync(resolved, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const name = entry.name.toLowerCase();
        if (UUID_RE.test(name) && name.startsWith(q)) {
          matches.add(name);
        }
      }
    } catch {}
  }

  const statePath =
    options.statePath !== undefined
      ? options.statePath
      : path.join(homeDir, '.gemini', 'config', 'scripts', '.session-guard-state.json');
  if (statePath) {
    try {
      if (fs.existsSync(statePath)) {
        const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          for (const key of Object.keys(raw)) {
            const lower = key.toLowerCase();
            if (UUID_RE.test(lower) && lower.startsWith(q)) {
              matches.add(lower);
            }
          }
        }
      }
    } catch {}
  }

  const candidates = [...matches].sort();
  return {
    uniqueId: candidates.length === 1 ? candidates[0] : null,
    candidates,
  };
}

async function listAllMatchingPages(options = {}) {
  let pageSize = Math.min(100, Math.max(1, options.pageSize || 100));
  const maxPages = Math.max(1, options.maxPages || 10);
  const all = [];
  let pageToken = '';
  let retriedSmallPage = false;

  for (let page = 0; page < maxPages; page++) {
    const payload = { pageSize };
    if (pageToken) payload.pageToken = pageToken;
    if (options.projectId) payload.projectId = options.projectId;
    if (options.parentConversationId !== undefined) payload.parentConversationId = options.parentConversationId;
    if (options.tags?.length) payload.tags = options.tags;
    if (options.includeArchived) payload.includeArchived = true;

    let res;
    try {
      res = await callConversationService('ListConversations', payload, options);
    } catch (err) {
      if (!retriedSmallPage && pageSize > 20 && isTimeoutError(err)) {
        retriedSmallPage = true;
        pageSize = 20;
        page -= 1;
        continue;
      }
      throw err;
    }
    const batch = Array.isArray(res.conversations) ? res.conversations : [];
    all.push(...batch);

    if (!res.nextPageToken || !options.allPages) break;
    pageToken = res.nextPageToken;
  }

  return all;
}

export async function findConversations(query, options = {}) {
  const trimmed = String(query || '').trim();
  if (!trimmed) {
    throw new Error('A conversation UUID or search query is required.');
  }

  if (isUuid(trimmed)) {
    const conv = await callConversationService('GetConversation', { conversationId: trimmed }, options);
    return {
      query: trimmed,
      directUuid: true,
      matches: [{ conversation: conv, score: 1000, matchType: 'uuid' }],
      best: conv,
    };
  }

  // Fast-path (< 5ms) for unique local short hex/UUID prefixes before paginating ListConversations.
  if (!options.all && !options.skipLocalPrefixLookup && HEX_PREFIX_RE.test(trimmed)) {
    const local = resolveLocalUuidPrefix(trimmed, options);
    if (local.uniqueId) {
      try {
        const conv = await callConversationService('GetConversation', { conversationId: local.uniqueId }, options);
        const matchesProject =
          !options.projectId ||
          String(conv?.metadata?.projectId || '').toLowerCase() === String(options.projectId).toLowerCase();
        if (conv?.id && matchesProject) {
          return {
            query: trimmed,
            directUuid: true,
            fastPath: 'local-prefix',
            matches: [{ conversation: conv, score: 450, matchType: 'uuid-prefix' }],
            best: conv,
          };
        }
      } catch {}
    }
  }

  const conversations = await listAllMatchingPages({
    ...options,
    pageSize: 100,
    allPages: true,
    maxPages: options.maxPages || 10,
  });

  const scored = [];
  for (const conv of conversations) {
    const { score, matchType } = scoreConversationMatch(conv, trimmed);
    if (score > 0) {
      scored.push({ conversation: conv, score, matchType, updatedAt: updateTimestamp(conv) });
    }
  }

  scored.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
  const limit = options.all ? options.limit || scored.length : 1;
  const matches = scored.slice(0, limit).map(({ conversation, score, matchType }) => ({
    conversation,
    score,
    matchType,
  }));

  return {
    query: trimmed,
    directUuid: false,
    totalMatches: scored.length,
    matches,
    best: matches[0]?.conversation || null,
  };
}

function formatConversationRow(conv, extra = '') {
  const id = conv?.id || '(unknown)';
  const title = displayTitle(conv);
  const state = (conv?.state?.runState || '').replace(/^RUN_STATE_/, '') || 'UNKNOWN';
  const archived = conv?.annotations?.archived ? ' [archived]' : '';
  const suffix = extra ? `  ${extra}` : '';
  return `${id}  [${state}]${archived}  ${title}${suffix}`;
}

function splitCsv(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parsePosInt(raw, flagName) {
  if (!/^[1-9]\d*$/.test(String(raw ?? ''))) {
    throw new Error(`${flagName} requires a positive integer.`);
  }
  return Number.parseInt(raw, 10);
}

function parseSubcommandFlags(argv, { valueFlags = {}, optionalValueFlags = {}, boolFlags = {}, positional = true } = {}) {
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (boolFlags[arg]) {
      boolFlags[arg]();
      continue;
    }

    const eqIdx = arg.indexOf('=');
    if (eqIdx > 0) {
      const key = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (valueFlags[key]) {
        valueFlags[key](val);
        continue;
      }
      if (optionalValueFlags[key]) {
        optionalValueFlags[key].apply(val);
        continue;
      }
    }

    if (optionalValueFlags[arg]) {
      const spec = optionalValueFlags[arg];
      const next = i + 1 < argv.length ? argv[i + 1] : '';
      if (next && !next.startsWith('-') && spec.accepts(next)) {
        spec.apply(argv[++i]);
      } else {
        spec.apply(spec.defaultValue);
      }
      continue;
    }

    if (valueFlags[arg]) {
      if (i + 1 >= argv.length) throw new Error(`${arg} requires a value.`);
      valueFlags[arg](argv[++i]);
      continue;
    }

    if (arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}". Run "contextuate agy conversation --help" for usage.`);
    }

    if (!positional) {
      throw new Error(`Unexpected argument "${arg}".`);
    }
    positionals.push(arg);
  }
  return positionals;
}

const VALID_SUBACTIONS = new Set([
  'list',
  'find',
  'get',
  'create',
  'update',
  'archive',
  'unarchive',
  'delete',
  'copy',
  'stamp',
  'models',
  'projects',
]);

export function parseConversationArgs(argv) {
  if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
    return { subaction: null, help: true };
  }

  const subaction = argv[0];
  const rest = argv.slice(1);
  if (!VALID_SUBACTIONS.has(subaction)) {
    throw new Error(
      `Unknown conversation subcommand "${subaction}". Expected: ${[...VALID_SUBACTIONS].join(', ')}.`,
    );
  }
  if (rest.includes('-h') || rest.includes('--help')) {
    return { subaction, help: true };
  }

  const opts = {
    subaction,
    help: false,
    json: false,
    quiet: false,
    includeArchived: false,
    includeSidecar: false,
    all: false,
    allPages: false,
    projectId: '',
    toProjectId: '',
    environmentId: '',
    title: '',
    model: '',
    thinking: '',
    agyBin: '',
    prompt: '',
    promptFile: '',
    tags: [],
    confirm: '',
    noProvenance: false,
    mode: '',
    to: '',
    toCurrent: false,
    keepExisting: false,
    force: false,
    stampSource: '',
    archiveSource: false,
    group: undefined,
    archived: undefined,
    pinned: undefined,
    starred: undefined,
    limit: undefined,
    lsAddress: '',
    csrfToken: '',
    query: '',
  };

  const commonValueFlags = {
    '--project': (v) => {
      opts.projectId = v;
    },
    '--ls-address': (v) => {
      opts.lsAddress = v;
    },
    '--csrf-token': (v) => {
      opts.csrfToken = v;
    },
    '--tags': (v) => {
      opts.tags.push(...splitCsv(v));
    },
    '--limit': (v) => {
      opts.limit = parsePosInt(v, '--limit');
    },
  };

  const commonBoolFlags = {
    '--json': () => {
      opts.json = true;
    },
    '--quiet': () => {
      opts.quiet = true;
    },
    '-q': () => {
      opts.quiet = true;
    },
    '--include-archived': () => {
      opts.includeArchived = true;
    },
    '--include-sidecar': () => {
      opts.includeSidecar = true;
    },
  };

  const extraValueFlags = {
    '--to-project': (v) => {
      opts.toProjectId = v;
    },
    '--environment': (v) => {
      opts.environmentId = v;
    },
    '--title': (v) => {
      opts.title = v;
    },
    '--model': (v) => {
      opts.model = v;
    },
    '--thinking': (v) => {
      opts.thinking = v;
    },
    '--effort': (v) => {
      opts.thinking = v;
    },
    '--agy-bin': (v) => {
      opts.agyBin = v;
    },
    '--prompt': (v) => {
      opts.prompt = v;
    },
    '--prompt-file': (v) => {
      opts.promptFile = v;
    },
    '--confirm': (v) => {
      opts.confirm = v;
    },
    '--group': (v) => {
      opts.group = v;
    },
    '--mode': (v) => {
      opts.mode = normalizeStampMode(v, 'range', { strict: true });
    },
    '--to': (v) => {
      opts.to = v;
    },
  };

  const optionalValueFlags = {
    '--stamp-source': {
      defaultValue: 'range',
      accepts: (v) => ['range', 'last', 'created', 'off'].includes(String(v).trim().toLowerCase()),
      apply: (v) => {
        opts.stampSource = normalizeStampMode(v, 'range', { strict: true });
      },
    },
  };

  const extraBoolFlags = {
    '--all': () => {
      opts.all = true;
    },
    '--closest': () => {
      opts.all = false;
    },
    '--all-pages': () => {
      opts.allPages = true;
    },
    '--archive': () => {
      opts.archived = true;
    },
    '--unarchive': () => {
      opts.archived = false;
    },
    '--pin': () => {
      opts.pinned = true;
    },
    '--unpin': () => {
      opts.pinned = false;
    },
    '--star': () => {
      opts.starred = true;
    },
    '--unstar': () => {
      opts.starred = false;
    },
    '--clear-group': () => {
      opts.group = '';
    },
    '--no-provenance': () => {
      opts.noProvenance = true;
    },
    '--to-current': () => {
      opts.toCurrent = true;
    },
    '--keep-existing': () => {
      opts.keepExisting = true;
    },
    '--force': () => {
      opts.force = true;
    },
    '--archive-source': () => {
      opts.archiveSource = true;
    },
    '--allow-empty': () => {
      opts.allowEmpty = true;
    },
  };

  const positionals = parseSubcommandFlags(rest, {
    valueFlags: { ...commonValueFlags, ...extraValueFlags },
    optionalValueFlags,
    boolFlags: { ...commonBoolFlags, ...extraBoolFlags },
    positional: subaction !== 'list' && subaction !== 'create' && subaction !== 'models',
  });

  if (positionals.length) {
    opts.query = positionals.join(' ');
  }

  return opts;
}

function emitOutput(opts, text, jsonPayload) {
  if (opts.quiet) return;
  if (opts.json) {
    console.log(JSON.stringify(jsonPayload, null, 2));
  } else {
    console.log(text);
  }
}

function resolveProjectOption(rawProject, opts) {
  if (!rawProject) return { id: '', name: null, project: null, matched: false };
  return resolveProjectSpec(rawProject, {
    projects: opts.projects,
    projectsDir: opts.projectsDir,
    appDataDir: opts.appDataDir,
    homeDir: opts.homeDir,
    env: opts.env || process.env,
  });
}

async function handleList(opts) {
  const limit = opts.limit || 20;
  const resolvedProject = resolveProjectOption(opts.projectId, opts);
  const conversations = await listAllMatchingPages({
    ...opts,
    projectId: resolvedProject.id || opts.projectId,
    pageSize: Math.min(100, limit),
    allPages: opts.allPages || limit > 100,
  });
  const sliced = opts.limit ? conversations.slice(0, opts.limit) : conversations;
  const lines = sliced.length
    ? sliced.map((c) => formatConversationRow(c))
    : ['No conversations found.'];
  emitOutput(opts, lines.join('\n'), { ok: true, count: sliced.length, conversations: sliced });
  return { ok: true, count: sliced.length, conversations: sliced };
}

async function handleFind(opts) {
  const cfg = resolveServiceConfig(opts);
  const resolvedProject = resolveProjectOption(opts.projectId, opts);
  const found = await findConversations(opts.query, {
    ...opts,
    projectId: resolvedProject.id || opts.projectId,
  });
  if (!found.best) {
    const msg = `No conversation matched "${opts.query}".`;
    emitOutput(opts, msg, { ok: false, query: opts.query, matches: [] });
    return { ok: false, query: opts.query, matches: [], error: msg };
  }

  const tokenInfo = issueConfirmToken(
    {
      conversationId: found.best.id,
      title: displayTitle(found.best),
      lsAddress: cfg.lsAddress,
    },
    { storePath: opts.confirmStorePath, now: opts.now },
  );

  const bestLink = formatConversationLink(found.best);
  const bestUrl = formatConversationUrl(found.best.id);
  const bestProjectId = found.best.metadata?.projectId || null;

  const lines = found.matches.map((m, idx) =>
    formatConversationRow(
      m.conversation,
      idx === 0 ? `(${m.matchType}, confirm: ${tokenInfo.token})` : `(${m.matchType})`,
    ),
  );
  if (bestLink) lines.push(`Link: ${bestLink}`);
  emitOutput(opts, lines.join('\n'), {
    ok: true,
    query: opts.query,
    directUuid: found.directUuid,
    conversationId: found.best.id,
    projectId: bestProjectId,
    url: bestUrl,
    markdownLink: bestLink,
    confirmToken: tokenInfo.token,
    confirmExpiresAt: new Date(tokenInfo.expiresAt).toISOString(),
    conversation: found.best,
    matches: found.matches,
  });

  return {
    ok: true,
    query: opts.query,
    directUuid: found.directUuid,
    conversationId: found.best.id,
    projectId: bestProjectId,
    url: bestUrl,
    markdownLink: bestLink,
    confirmToken: tokenInfo.token,
    conversation: found.best,
    matches: found.matches,
  };
}

async function handleGet(opts) {
  const found = await findConversations(opts.query, opts);
  if (!found.best) {
    const msg = `No conversation matched "${opts.query}".`;
    emitOutput(opts, msg, { ok: false, query: opts.query });
    return { ok: false, error: msg };
  }

  const conv = found.directUuid
    ? found.best
    : await callConversationService('GetConversation', { conversationId: found.best.id }, opts);

  const url = formatConversationUrl(conv.id);
  const markdownLink = formatConversationLink(conv);
  const projectId = conv.metadata?.projectId || null;

  const text = [
    `ID:         ${conv.id}`,
    `Title:      ${displayTitle(conv)}`,
    `Link:       ${markdownLink}`,
    `Project:    ${projectId || '(none)'}`,
    `Run State:  ${conv.state?.runState || 'UNKNOWN'}`,
    `Archived:   ${Boolean(conv.annotations?.archived)}`,
    `Pinned:     ${Boolean(conv.annotations?.pinned)}`,
    `Starred:    ${Boolean(conv.annotations?.starred)}`,
    `Updated:    ${conv.state?.updateTime || '(unknown)'}`,
  ].join('\n');

  const result = {
    ok: true,
    conversationId: conv.id,
    projectId,
    url,
    markdownLink,
    conversation: conv,
  };
  emitOutput(opts, text, result);
  return result;
}

function readPromptText(opts) {
  if (opts.promptFile) {
    return fs.readFileSync(path.resolve(opts.promptFile), 'utf8').trim();
  }
  return String(opts.prompt || '').trim();
}

async function handleCreate(opts) {
  const cfg = resolveServiceConfig(opts);
  const env = opts.env || process.env;
  let resolvedProject = { id: '', name: null, project: null, matched: false };
  if (opts.projectId) {
    resolvedProject = resolveProjectOption(opts.projectId, opts);
  } else if (cfg.currentProjectId) {
    const catalog = Array.isArray(opts.projects)
      ? opts.projects
      : listProjects({
          projectsDir: opts.projectsDir,
          appDataDir: opts.appDataDir,
          homeDir: opts.homeDir,
          env,
        });
    const known = catalog.find((p) => p.id.toLowerCase() === cfg.currentProjectId.toLowerCase()) || null;
    resolvedProject = { id: cfg.currentProjectId, name: known?.name || null, project: known, matched: Boolean(known) };
  }
  const projectId = resolvedProject.id || cfg.currentProjectId;
  const payload = {};
  if (projectId) payload.projectId = projectId;
  if (opts.environmentId) {
    if (!projectId) throw new Error('--environment requires --project (or $ANTIGRAVITY_PROJECT_ID).');
    payload.environmentId = opts.environmentId;
  }
  if (opts.title) payload.title = opts.title;
  const resolvedModel =
    opts.model || opts.thinking
      ? resolveModelSpec(opts.model, opts.thinking, {
          models: opts.models,
          agyBin: opts.agyBin || 'agy',
          env,
          execImpl: opts.execImpl,
        })
      : resolveDefaultModel({
          models: opts.models,
          agyBin: opts.agyBin || 'agy',
          env,
          execImpl: opts.execImpl,
        });
  if (resolvedModel) payload.model = resolvedModel;
  if (opts.tags?.length) payload.tags = opts.tags;

  let promptText = readPromptText(opts);
  if (!promptText && !opts.allowEmpty) {
    throw new Error(
      'Refusing to create a blank conversation without an initial prompt. Pass --prompt "<text>" or --prompt-file <path> (or --allow-empty if an intentionally blank thread is required).',
    );
  }
  if (promptText) {
    const hasProvenanceHeader = /^\s*\[(?:Spawned|Copied) from conversation\b/i.test(promptText);
    if (!opts.noProvenance && cfg.currentConversationId && !hasProvenanceHeader) {
      const provenance = buildProvenanceHeader({
        verb: 'Spawned from',
        conversationId: cfg.currentConversationId,
        projectId: cfg.currentProjectId,
        env,
      });
      if (provenance) {
        promptText = `${provenance}\n\n${promptText}`;
      }
    }
    payload.prompt = [{ text: promptText }];
  }

  const res = await callConversationService('CreateConversation', payload, opts);
  let conv = res.conversation || res;
  const requestedGroup = typeof opts.group === 'string' && opts.group.trim() ? opts.group.trim() : '';
  if (requestedGroup && conv?.id) {
    const upd = await callConversationService(
      'UpdateConversation',
      { conversationId: conv.id, annotations: { conversationGroupId: requestedGroup } },
      opts,
    );
    conv = upd.conversation || conv;
  }
  const url = formatConversationUrl(conv.id);
  const markdownLink = formatConversationLink(conv, opts.title);
  const effectiveProjectId = conv.metadata?.projectId || projectId || null;
  const effectiveGroupId = conv.annotations?.conversationGroupId || requestedGroup || null;
  const source = buildSessionMetadata({
    conversationId: cfg.currentConversationId,
    projectId: cfg.currentProjectId,
    env,
  });

  const lines = [
    `Created: ${formatConversationRow(conv)}`,
    `Link:    ${markdownLink}`,
    `Project: ${resolvedProject.name ? `${resolvedProject.name} (${effectiveProjectId || 'none'})` : effectiveProjectId || '(none)'}`,
  ];
  if (effectiveGroupId) lines.push(`Group:   ${effectiveGroupId}`);
  if (resolvedModel) lines.push(`Model:   ${resolvedModel}`);
  if (source?.conversationId) {
    lines.push(
      `Source:  ${source.conversationId}${source.projectId ? ` (project: ${source.projectId})` : ''}`,
    );
  }
  lines.push(`Tip:     ${LINK_DISPLAY_HINT}`);

  const result = {
    ok: true,
    conversationId: conv.id,
    projectId: effectiveProjectId,
    projectName: resolvedProject.name || null,
    groupId: effectiveGroupId,
    model: resolvedModel || null,
    url,
    markdownLink,
    source,
    hint: LINK_DISPLAY_HINT,
    conversation: conv,
  };
  emitOutput(opts, lines.join('\n'), result);
  return result;
}

async function handleUpdate(opts, overrides = {}) {
  const effectiveOpts = {
    ...opts,
    ...overrides,
    includeArchived: overrides.includeArchived ?? opts.includeArchived,
  };
  const found = await findConversations(effectiveOpts.query, effectiveOpts);
  if (!found.best) {
    const msg = `No conversation matched "${effectiveOpts.query}".`;
    emitOutput(effectiveOpts, msg, { ok: false, query: effectiveOpts.query });
    return { ok: false, error: msg };
  }

  const annotations = {};
  if (effectiveOpts.title) annotations.title = effectiveOpts.title;
  if (effectiveOpts.archived !== undefined) annotations.archived = effectiveOpts.archived;
  if (effectiveOpts.pinned !== undefined) annotations.pinned = effectiveOpts.pinned;
  if (effectiveOpts.starred !== undefined) annotations.starred = effectiveOpts.starred;
  if (effectiveOpts.tags?.length) annotations.tags = effectiveOpts.tags;
  if (effectiveOpts.group !== undefined) annotations.conversationGroupId = effectiveOpts.group;

  if (!Object.keys(annotations).length) {
    throw new Error(
      'No update fields provided. Specify at least one of: --title, --archive/--unarchive, --pin/--unpin, --star/--unstar, --tags, --group/--clear-group.',
    );
  }

  const updated = await callConversationService(
    'UpdateConversation',
    { conversationId: found.best.id, annotations },
    effectiveOpts,
  );
  emitOutput(effectiveOpts, `Updated: ${formatConversationRow(updated)}`, { ok: true, conversation: updated });
  return { ok: true, conversation: updated };
}

async function handleDelete(opts) {
  const cfg = resolveServiceConfig(opts);
  const found = await findConversations(opts.query, opts);
  if (!found.best) {
    const msg = `No conversation matched "${opts.query}".`;
    emitOutput(opts, msg, { ok: false, deleted: false, query: opts.query });
    return { ok: false, deleted: false, error: msg };
  }

  const target = found.best;
  if (!opts.confirm) {
    const tokenInfo = issueConfirmToken(
      {
        conversationId: target.id,
        title: displayTitle(target),
        lsAddress: cfg.lsAddress,
      },
      { storePath: opts.confirmStorePath, now: opts.now },
    );
    const text = [
      'Delete requires confirmation (no changes made):',
      `  ID:      ${target.id}`,
      `  Title:   ${displayTitle(target)}`,
      `  Project: ${target.metadata?.projectId || '(none)'}`,
      `  Token:   ${tokenInfo.token} (expires in 5m, single-use)`,
      `Re-run with: contextuate agy conversation delete ${target.id} --confirm ${tokenInfo.token}`,
    ].join('\n');
    emitOutput(opts, text, {
      ok: false,
      deleted: false,
      requiresConfirm: true,
      conversationId: target.id,
      confirmToken: tokenInfo.token,
      conversation: target,
    });
    return {
      ok: false,
      deleted: false,
      requiresConfirm: true,
      conversationId: target.id,
      confirmToken: tokenInfo.token,
      conversation: target,
    };
  }

  const check = consumeConfirmToken(
    opts.confirm,
    { conversationId: target.id, lsAddress: cfg.lsAddress },
    { storePath: opts.confirmStorePath, now: opts.now },
  );
  if (!check.ok) {
    emitOutput(opts, `Delete aborted: ${check.reason}`, {
      ok: false,
      deleted: false,
      conversationId: target.id,
      error: check.reason,
    });
    return { ok: false, deleted: false, conversationId: target.id, error: check.reason };
  }

  await callConversationService('DeleteConversation', { conversationId: target.id }, opts);
  emitOutput(opts, `Deleted: ${target.id}  ${displayTitle(target)}`, {
    ok: true,
    deleted: true,
    conversationId: target.id,
    title: displayTitle(target),
  });
  return { ok: true, deleted: true, conversationId: target.id, title: displayTitle(target) };
}

async function stampConversationRecord(source, { mode = 'range', archive = false, force = false, now = null, callOpts = {} } = {}) {
  const effectiveMode = normalizeStampMode(mode, 'range', { strict: true });
  const prevTitle = displayTitle(source);
  const baseTitle = cleanSuccessorTitle(prevTitle);
  const stampedTitle =
    effectiveMode === 'off'
      ? prevTitle
      : formatStampedTitle(prevTitle, {
          createTime: source.metadata?.createTime,
          updateTime: source.state?.updateTime,
          mode: effectiveMode,
          now,
        });

  const annotations = {};
  if (effectiveMode !== 'off' && stampedTitle) {
    annotations.title = stampedTitle;
  }

  let archived = false;
  let skippedArchiveReason = null;
  if (archive) {
    if (source.annotations?.pinned && !force) {
      skippedArchiveReason = 'pinned';
    } else {
      annotations.archived = true;
      archived = true;
    }
  }

  let updated = source;
  if (Object.keys(annotations).length > 0) {
    const res = await callConversationService(
      'UpdateConversation',
      { conversationId: source.id, annotations },
      callOpts,
    );
    updated = res.conversation || res;
  }

  return {
    conversationId: source.id,
    previousTitle: prevTitle,
    baseTitle,
    stampedTitle,
    mode: effectiveMode,
    archived,
    skippedArchiveReason,
    conversation: updated,
  };
}

async function handleStamp(opts) {
  const cfg = resolveServiceConfig(opts);
  const mode = normalizeStampMode(opts.mode || 'range', 'range', { strict: true });
  const found = await findConversations(opts.query, opts);
  if (!found.best) {
    const msg = `No conversation matched "${opts.query}".`;
    emitOutput(opts, msg, { ok: false, query: opts.query });
    return { ok: false, error: msg };
  }

  const source = found.directUuid
    ? found.best
    : await callConversationService('GetConversation', { conversationId: found.best.id }, opts);

  const stamped = await stampConversationRecord(source, {
    mode,
    archive: opts.archived === true,
    force: opts.force === true,
    now: opts.now,
    callOpts: opts,
  });

  // Optional title carry-over to target thread (--to <query|uuid> or --to-current).
  // Overwrites target annotations.title by default (Antigravity auto-populates annotations.title
  // seconds into Turn 1), unless --keep-existing is explicitly requested.
  let carriedTo = null;
  let carryWarning = null;
  const rawTarget = opts.to || (opts.toCurrent ? cfg.currentConversationId : '');
  if (rawTarget) {
    try {
      const targetFound = await findConversations(rawTarget, opts);
      const targetConv = targetFound.best
        ? targetFound.directUuid
          ? targetFound.best
          : await callConversationService('GetConversation', { conversationId: targetFound.best.id }, opts)
        : null;
      if (!targetConv) {
        carryWarning = `Target conversation "${rawTarget}" not found for title carry-over.`;
      } else if (targetConv.id === source.id) {
        carriedTo = { conversationId: targetConv.id, skipped: true, reason: 'same-conversation' };
      } else {
        const existingTargetTitle = String(targetConv.annotations?.title || '').trim();
        if (opts.keepExisting && existingTargetTitle && existingTargetTitle !== stamped.baseTitle) {
          carriedTo = {
            conversationId: targetConv.id,
            title: existingTargetTitle,
            skipped: true,
            reason: 'keep-existing',
          };
        } else {
          const updTarget = await callConversationService(
            'UpdateConversation',
            { conversationId: targetConv.id, annotations: { title: stamped.baseTitle } },
            opts,
          );
          carriedTo = {
            conversationId: targetConv.id,
            title: stamped.baseTitle,
            skipped: false,
            conversation: updTarget.conversation || updTarget,
          };
        }
      }
    } catch (err) {
      carryWarning = `Failed to carry title to "${rawTarget}": ${err?.message || err}`;
    }
  }

  const lines = [`Stamped: ${stamped.conversationId}  ${stamped.stampedTitle}`];
  if (stamped.archived) lines.push('Archived: true');
  if (stamped.skippedArchiveReason) {
    lines.push(`Archive:  skipped (${stamped.skippedArchiveReason}; pass --force to archive pinned threads)`);
  }
  if (carriedTo && !carriedTo.skipped) {
    lines.push(`Carried:  ${carriedTo.conversationId} -> ${carriedTo.title}`);
  } else if (carriedTo?.skipped) {
    lines.push(`Carried:  skipped (${carriedTo.reason})`);
  }
  if (carryWarning) lines.push(`Warning:  ${carryWarning}`);

  const result = {
    ok: true,
    ...stamped,
    carriedTo,
    ...(carryWarning ? { warning: carryWarning } : {}),
  };
  emitOutput(opts, lines.join('\n'), result);
  return result;
}

async function handleCopy(opts) {
  const cfg = resolveServiceConfig(opts);
  const found = await findConversations(opts.query, opts);
  if (!found.best) {
    const msg = `No conversation matched "${opts.query}".`;
    emitOutput(opts, msg, { ok: false, query: opts.query });
    return { ok: false, error: msg };
  }

  const source = found.directUuid
    ? found.best
    : await callConversationService('GetConversation', { conversationId: found.best.id }, opts);

  const rawTargetProject = opts.toProjectId || opts.projectId;
  const resolvedTargetProject = rawTargetProject
    ? resolveProjectOption(rawTargetProject, opts)
    : { id: source.metadata?.projectId || cfg.currentProjectId, name: null, project: null, matched: false };
  const targetProjectId = resolvedTargetProject.id || source.metadata?.projectId || cfg.currentProjectId;
  const sourceProjectId = source.metadata?.projectId || cfg.currentProjectId || '';
  const wantSourceStamp = Boolean(opts.stampSource && opts.stampSource !== 'off');
  const wantSourceArchive = Boolean(opts.archiveSource);
  const sourceTitle = displayTitle(source);
  const title = opts.title || (wantSourceStamp || wantSourceArchive ? cleanSuccessorTitle(sourceTitle) : `Copy of ${sourceTitle}`);
  const tags = opts.tags?.length ? opts.tags : source.annotations?.tags || source.metadata?.tags || [];
  const customPrompt = readPromptText(opts);
  const env = opts.env || process.env;
  const provenanceHeader = buildProvenanceHeader({
    verb: 'Copied from',
    conversationId: source.id,
    projectId: sourceProjectId,
    title: sourceTitle,
    env,
  });
  const promptText = customPrompt
    ? `${provenanceHeader}\n\n${customPrompt}`
    : `${provenanceHeader}\n\nSummary: ${source.state?.summary || '(none)'}`;

  const payload = {
    title,
    prompt: [{ text: promptText }],
  };
  if (targetProjectId) payload.projectId = targetProjectId;
  const resolvedModel =
    opts.model || opts.thinking
      ? resolveModelSpec(opts.model, opts.thinking, {
          models: opts.models,
          agyBin: opts.agyBin || 'agy',
          env,
          execImpl: opts.execImpl,
        })
      : resolveDefaultModel({
          models: opts.models,
          agyBin: opts.agyBin || 'agy',
          env,
          execImpl: opts.execImpl,
        });
  if (resolvedModel) payload.model = resolvedModel;
  if (tags.length) payload.tags = tags;

  const res = await callConversationService('CreateConversation', payload, opts);
  const created = res.conversation || res;

  // Stamp/archive source ONLY after CreateConversation succeeds; degrade non-fatally on error.
  let sourceStamp = null;
  let sourceStampWarning = null;
  if (wantSourceStamp || wantSourceArchive) {
    try {
      sourceStamp = await stampConversationRecord(source, {
        mode: wantSourceStamp ? opts.stampSource : 'off',
        archive: wantSourceArchive,
        force: opts.force === true,
        now: opts.now,
        callOpts: opts,
      });
    } catch (err) {
      sourceStampWarning = `Source thread ${source.id} was not stamped: ${err?.message || err}`;
    }
  }

  const url = formatConversationUrl(created.id);
  const markdownLink = formatConversationLink(created, title);
  const effectiveProjectId = created.metadata?.projectId || targetProjectId || null;
  const sourceMeta = buildSessionMetadata({
    conversationId: source.id,
    projectId: sourceProjectId,
    title: sourceStamp?.stampedTitle || sourceTitle,
    env,
  });

  const lines = [
    `Copied ${source.id} -> ${formatConversationRow(created)}`,
    `Link:    ${markdownLink}`,
    `Project: ${resolvedTargetProject.name ? `${resolvedTargetProject.name} (${effectiveProjectId || 'none'})` : effectiveProjectId || '(none)'}`,
  ];
  if (resolvedModel) lines.push(`Model:   ${resolvedModel}`);
  lines.push(
    `Source:  ${sourceMeta.markdownLink}${sourceMeta.projectId ? ` (project: ${sourceMeta.projectId})` : ''}`,
  );
  if (sourceStamp) {
    lines.push(
      `Stamped: ${sourceStamp.stampedTitle}${sourceStamp.archived ? ' [archived]' : sourceStamp.skippedArchiveReason ? ` (archive skipped: ${sourceStamp.skippedArchiveReason})` : ''}`,
    );
  }
  if (sourceStampWarning) {
    lines.push(`Warning: ${sourceStampWarning}`);
  }
  lines.push(`Tip:     ${LINK_DISPLAY_HINT}`);

  const result = {
    ok: true,
    conversationId: created.id,
    projectId: effectiveProjectId,
    projectName: resolvedTargetProject.name || null,
    model: resolvedModel || null,
    url,
    markdownLink,
    sourceConversationId: source.id,
    sourceProjectId: sourceProjectId || null,
    source: sourceMeta,
    ...(sourceStamp ? { sourceStamp } : {}),
    ...(sourceStampWarning ? { sourceStampWarning } : {}),
    hint: LINK_DISPLAY_HINT,
    conversation: created,
  };
  emitOutput(opts, lines.join('\n'), result);
  return result;
}

async function handleModels(opts) {
  const models = opts.models || listAvailableModels({
    agyBin: opts.agyBin || 'agy',
    env: opts.env || process.env,
    execImpl: opts.execImpl,
  });
  const lines = models.length
    ? models.map((m) => `${m.id.padEnd(32)} ${m.label}${m.thinking ? `  [thinking: ${m.thinking}]` : ''}`)
    : ['No models returned by agy models.'];
  emitOutput(opts, lines.join('\n'), { ok: true, count: models.length, models });
  return { ok: true, count: models.length, models };
}

async function handleProjects(opts) {
  const env = opts.env || process.env;
  const currentProjectId = (env.ANTIGRAVITY_PROJECT_ID || '').trim() || null;
  let projects = Array.isArray(opts.projects)
    ? opts.projects
    : listProjects({
        projectsDir: opts.projectsDir,
        appDataDir: opts.appDataDir,
        homeDir: opts.homeDir,
        env,
        includeSidecar: opts.includeSidecar,
      });

  if (opts.query) {
    projects = projects
      .map((p) => ({ project: p, ...scoreProjectMatch(p, opts.query) }))
      .filter((m) => m.score > 0)
      .sort((a, b) => b.score - a.score || a.project.name.localeCompare(b.project.name))
      .map((m) => m.project);
  }

  const enriched = projects.map((p) => ({
    ...p,
    isCurrent: Boolean(currentProjectId && p.id === currentProjectId),
  }));

  const lines = enriched.length
    ? enriched.map((p) => {
        const marker = p.isCurrent ? '*' : ' ';
        const folder = p.primaryFolder ? `  (${p.primaryFolder})` : '';
        return `${marker} ${p.id}  ${p.name}${folder}`;
      })
    : [opts.query ? `No projects matched "${opts.query}".` : 'No Antigravity projects found.'];

  const payload = { ok: true, count: enriched.length, currentProjectId, projects: enriched };
  emitOutput(opts, lines.join('\n'), payload);
  return payload;
}

export async function runConversation(opts = {}) {
  const sub = opts.subaction;
  if (sub === 'list') return handleList(opts);
  if (sub === 'find') return handleFind(opts);
  if (sub === 'get') return handleGet(opts);
  if (sub === 'create') return handleCreate(opts);
  if (sub === 'update') return handleUpdate(opts);
  if (sub === 'archive') return handleUpdate(opts, { archived: true });
  if (sub === 'unarchive') return handleUpdate(opts, { archived: false, includeArchived: true });
  if (sub === 'delete') return handleDelete(opts);
  if (sub === 'copy') return handleCopy(opts);
  if (sub === 'stamp') return handleStamp(opts);
  if (sub === 'models') return handleModels(opts);
  if (sub === 'projects') return handleProjects(opts);
  throw new Error(`Unknown conversation subcommand "${sub}".`);
}

export function printConversationHelp(subaction = null) {
  if (subaction && VALID_SUBACTIONS.has(subaction)) {
    console.log(`Usage: contextuate agy conversation ${subaction} [query|uuid] [options]

Calls Antigravity's local ConversationService ($ANTIGRAVITY_LS_ADDRESS).
Run "contextuate agy conversation --help" to see all conversation subcommands and options.`);
    return;
  }

  console.log(`Usage: contextuate agy conversation <subcommand> [query|uuid] [options]

Manage conversations on the active Antigravity surface via ConversationService
($ANTIGRAVITY_LS_ADDRESS + $ANTIGRAVITY_CSRF_TOKEN).

Subcommands:
  list                List conversations (--project, --tags, --include-archived, --limit, --all-pages)
  find <query|uuid>   Find by exact UUID or ranked name/summary (--all, --closest, --limit)
                      Issues a 5-minute single-use confirmToken for safe delete
  get <query|uuid>    Find + fetch full conversation metadata and runState
  create              Create a conversation (--project, --title, --model, --thinking/--effort, --tags, --group, --prompt, --prompt-file, --no-provenance, --allow-empty)
  update <query|uuid> Find + update annotations (--title, --archive/--unarchive, --pin/--unpin, --star/--unstar, --tags, --group/--clear-group)
  archive <query|id>  Shortcut for: update <query|id> --archive
  unarchive <q|id>    Shortcut for: update <query|id> --unarchive --include-archived
  delete <query|uuid> Find + require --confirm <token> from find/preview before deleting
  copy <query|uuid>   Handoff-copy to another project (--to-project, --model, --thinking, --prompt, --stamp-source [mode], --archive-source)
  stamp <query|uuid>  Date-stamp a retired thread title (--mode <range|last|created>, --archive, --to <id>|--to-current, --keep-existing, --force)
  models              List live available models and thinking levels from "agy models"
  projects [query]    List/search Antigravity projects (name, folder, UUID; * marks current)

Common Options:
  --project <name|id> Filter or target a project by name, folder, or UUID
  --include-archived  Include archived conversations in list/find
  --include-sidecar   Include internal sidecar projects in projects listing
  --json              Emit machine-readable JSON
  -q, --quiet         Suppress stdout output
  -h, --help          Show this help`);
}

export const CONVERSATION_SUBCOMMAND = {
  name: 'conversation',
  summary: 'Manage Antigravity conversations via ConversationService (find, list, get, create, update, archive, delete, copy)',
  parseArgs: parseConversationArgs,
  run: runConversation,
  printHelp: (opts) => printConversationHelp(opts?.subaction || null),
};
