#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  callConversationService,
  formatConversationLink,
  formatConversationUrl,
  listProjects,
  resolveDefaultModel,
  resolveModelSpec,
  resolveProjectSpec,
  resolveServiceConfig,
} from './agy-conversation.mjs';
import {
  formatOriginStatusTitle,
  formatPhaseTitle,
  formatStampedTitle,
  normalizeStampMode,
} from './conversation-titles.mjs';
import { getForkestratorConfig, getForkestratorDir } from './runtime-config.mjs';

export { formatPhaseTitle };

const MANIFEST_VERSION = 1;
const VALID_SUBACTIONS = new Set([
  'init',
  'next',
  'spawn',
  'expand',
  'watch',
  'report',
  'pause',
  'resume',
  'abort',
  'gate',
  'steer',
  'status',
  'list',
  'search',
  'close',
  'prune',
]);
const VALID_REPORT_STATUSES = new Set(['running', 'waiting', 'blocked', 'failed', 'completed']);

function isoNow(now = null) {
  if (now instanceof Date) return now.toISOString();
  if (typeof now === 'number') return new Date(now).toISOString();
  return new Date().toISOString();
}

function padPhase(phaseNum) {
  return String(Math.max(0, Math.trunc(Number(phaseNum) || 0))).padStart(2, '0');
}

function slugify(input, maxLen = 32) {
  const slug = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '');
  return slug || 'fork';
}

export function generateGroupId(title = '') {
  const shortHex = crypto.randomBytes(4).toString('hex');
  return `${slugify(title, 28)}-${shortHex}`;
}

function sanitizeGroupId(raw) {
  const val = String(raw || '').trim();
  if (!val) return '';
  if (!/^[a-zA-Z0-9._-]+$/.test(val) || val === '.' || val === '..') {
    throw new Error(`Invalid group ID "${val}". Use only letters, digits, '.', '_', or '-'.`);
  }
  return val;
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function writeTextAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function getGroupPaths(baseDir, groupId) {
  const groupDir = path.join(baseDir, groupId);
  return {
    groupDir,
    manifestPath: path.join(groupDir, 'manifest.json'),
    artifactsDir: path.join(groupDir, 'artifacts'),
    specPath: path.join(groupDir, 'artifacts', 'spec.md'),
    handoffPath: path.join(groupDir, 'artifacts', 'handoff.md'),
    sessionsDir: path.join(groupDir, 'sessions'),
  };
}

function sessionLedgerPath(sessionsDir, phaseNum, sessionId) {
  const safeId = String(sessionId || 'local').replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(sessionsDir, `${padPhase(phaseNum)}-${safeId}.json`);
}

function sessionSnapshotPath(sessionsDir, phaseNum, sessionId) {
  const safeId = String(sessionId || 'local').replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(sessionsDir, `${padPhase(phaseNum)}-${safeId}.handoff.md`);
}

function detectGitInfo(cwd, execImpl = execFileSync) {
  if (!cwd) return { commitSha: null, branch: null, dirty: false };
  try {
    const commitSha = String(
      execImpl('git', ['rev-parse', '--short', 'HEAD'], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 4000,
      }),
    ).trim();
    const branch = String(
      execImpl('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 4000,
      }),
    ).trim();
    const porcelain = String(
      execImpl('git', ['status', '--porcelain'], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 4000,
      }),
    ).trim();
    return { commitSha: commitSha || null, branch: branch || null, dirty: Boolean(porcelain) };
  } catch {
    return { commitSha: null, branch: null, dirty: false };
  }
}

function loadAllManifests(baseDir) {
  if (!fs.existsSync(baseDir)) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(baseDir, entry.name, 'manifest.json');
    const manifest = readJsonSafe(manifestPath);
    if (manifest && manifest.groupId) {
      results.push({ groupId: manifest.groupId, manifest, paths: getGroupPaths(baseDir, entry.name) });
    }
  }
  results.sort((a, b) => String(b.manifest.updatedAt || '').localeCompare(String(a.manifest.updatedAt || '')));
  return results;
}

function resolveGroupRecord(baseDir, explicitGroupId = '', currentConversationId = '') {
  if (explicitGroupId) {
    const groupId = sanitizeGroupId(explicitGroupId);
    const paths = getGroupPaths(baseDir, groupId);
    const manifest = readJsonSafe(paths.manifestPath);
    if (!manifest) {
      throw new Error(`Forkestration group "${groupId}" not found under ${baseDir}.`);
    }
    return { groupId, manifest, paths };
  }

  const all = loadAllManifests(baseDir);
  if (currentConversationId) {
    const match = all.find(
      (item) =>
        item.manifest.originSessionId === currentConversationId ||
        (Array.isArray(item.manifest.phases) &&
          item.manifest.phases.some((p) => p.sessionId === currentConversationId)),
    );
    if (match) return match;
  }

  const active = all.filter((item) => item.manifest.status === 'active');
  if (active.length === 1) return active[0];
  if (active.length > 1) {
    const ids = active.map((a) => a.groupId).join(', ');
    throw new Error(`Multiple active forkestration groups (${ids}). Pass an explicit <groupId>.`);
  }
  throw new Error('No active forkestration group found. Run "ctxu8 agy fork init --title ..." first.');
}

function resolveProjectTarget(opts, env) {
  const cfg = resolveServiceConfig(opts);
  if (opts.projectId) {
    const resolved = resolveProjectSpec(opts.projectId, {
      projects: opts.projects,
      projectsDir: opts.projectsDir,
      appDataDir: opts.appDataDir,
      homeDir: opts.homeDir,
      env,
    });
    if (!resolved.matched && !resolved.id) {
      throw new Error(`Could not resolve project "${opts.projectId}".`);
    }
    return { id: resolved.id, name: resolved.name || null };
  }
  if (cfg.currentProjectId) {
    const catalog = Array.isArray(opts.projects)
      ? opts.projects
      : listProjects({
          projectsDir: opts.projectsDir,
          appDataDir: opts.appDataDir,
          homeDir: opts.homeDir,
          env,
        });
    const known = catalog.find((p) => p.id.toLowerCase() === cfg.currentProjectId.toLowerCase()) || null;
    return { id: cfg.currentProjectId, name: known?.name || null };
  }
  return { id: null, name: null };
}

function hasLiveService(opts) {
  const cfg = resolveServiceConfig(opts);
  return Boolean(cfg.lsAddress && cfg.csrfToken);
}

function emitOutput(opts, text, jsonObj) {
  if (opts.quiet) return;
  if (opts.json) {
    console.log(JSON.stringify(jsonObj, null, 2));
  } else {
    console.log(text);
  }
}

function buildStarterSpec({ groupId, title, totalPhases, worktree, branch, verify }) {
  return `# ${title} — Master Spec

- **Group ID:** \`${groupId}\`
- **Total Phases:** ${totalPhases}
- **Worktree / Repo:** ${worktree || '(current workspace)'}
- **Branch:** ${branch || '(current branch)'}
- **Verify Command:** ${verify ? `\`${verify}\`` : '(per-phase)'}

## Architecture & Scope

_(Record stable architecture, invariants, and phase breakdown here. Keep this file mostly static across phases; put phase-to-phase discoveries and active guardrails in \`handoff.md\`.)_

## Phase Plan

${Array.from({ length: totalPhases }, (_, i) => `### Phase ${i + 1}\n- Goal:\n- Entry criteria:\n- Exit / verification criteria:\n`).join('\n')}
`;
}

function buildStarterHandoff({ groupId, title, totalPhases }) {
  return `# ${title} — Living Handoff

- **Group ID:** \`${groupId}\`
- **Total Phases:** ${totalPhases}

## Active Guardrails & Discoveries

_(Keep this file compact so every spawned phase reads it in a single turn. Update before running \`ctxu8 agy fork next\`.)_

## Phase Log

| Phase | Status | Session | Commit | Notes |
|---|---|---|---|---|
`;
}

function buildNextPhasePrompt({
  manifest,
  paths,
  nextPhase,
  prevPhase,
  prevSessionId,
  commitSha,
  customPrompt,
  gateMode = 'auto',
  depth = 0,
  dynamic = false,
  expandedByPhase = null,
  steeringNotes = [],
}) {
  const effectiveGateMode = gateMode === 'gated' ? 'gated' : 'auto';
  const isDynamic = Boolean(dynamic || depth >= 1);
  const depthTag = isDynamic ? ` depth=${depth || 1}` : '';
  const lines = [
    `[Forkestrator group=${manifest.groupId} phase=${nextPhase}/${manifest.totalPhases} gate=${effectiveGateMode}${depthTag} origin=${manifest.originSessionId || 'local'} prev=${prevSessionId || 'local'}]`,
    '',
    `## Forkestration Handoff — Phase ${nextPhase}/${manifest.totalPhases}: ${manifest.title}`,
    '',
    `- **Group ID:** \`${manifest.groupId}\``,
    `- **Gate Mode:** \`${effectiveGateMode}\`${effectiveGateMode === 'gated' ? ' (Brief & Wait — approval required before execution)' : ''}`,
    `- **Living Handoff (read first):** \`${paths.handoffPath}\``,
    `- **Master Spec (reference as needed):** \`${paths.specPath}\``,
  ];
  if (isDynamic) {
    const parentNote =
      expandedByPhase !== null && expandedByPhase !== undefined
        ? ` (expanded from Phase ${expandedByPhase}; cannot expand further)`
        : ' (dynamic sub-phase; cannot expand further)';
    lines.push(`- **Phase Depth:** \`depth=${depth || 1}\`${parentNote}`);
  }
  if (manifest.worktree) lines.push(`- **Worktree / Repo:** \`${manifest.worktree}\``);
  if (manifest.branch) lines.push(`- **Branch:** \`${manifest.branch}\``);
  if (commitSha) lines.push(`- **Expected HEAD:** \`${commitSha}\``);
  if (manifest.verify) lines.push(`- **Verify Command:** \`${manifest.verify}\``);
  if (prevSessionId) {
    lines.push(`- **Previous Phase (${prevPhase}):** [Phase ${prevPhase}](conversation://${prevSessionId})`);
  }
  if (manifest.originSessionId && manifest.originSessionId !== prevSessionId) {
    lines.push(`- **Origin Session:** [Phase 0](conversation://${manifest.originSessionId})`);
  }
  if (effectiveGateMode === 'gated') {
    lines.push(
      '',
      '### Gate Mode: Brief & Wait (Turn 1 is READ-ONLY)',
      '1. **Do NOT execute yet:** On this first turn, do **not** edit/write files, run shell commands, spawn subagents/swarms, or advance phases (enforced by `session-guard` until the user replies).',
      `2. Read \`${paths.handoffPath}\` (and \`${paths.specPath}\` if needed) using read-only file reads.`,
      `3. Present a concise **Phase ${nextPhase}/${manifest.totalPhases} Gate Brief** directly in chat covering:`,
      '   - Exact scope and planned actions for this phase',
      '   - Verified preconditions, repo/branch/HEAD, and active guardrails',
      '   - Any open questions, approvals, or risk boundaries',
      '4. **Stop and ask the user for confirmation to proceed.** Once the user replies in Turn 2+, follow the Execution Rules below.',
    );
  }
  lines.push(
    '',
    effectiveGateMode === 'gated' ? '### Execution Rules (After User Approval)' : '### Execution Rules',
    '1. Follow `gemini-orchestrator` and `gemini-forkestrator` for this phase.',
    `2. Read \`${paths.handoffPath}\` first; consult \`${paths.specPath}\` only for static spec details.`,
    nextPhase < manifest.totalPhases
      ? `3. When Phase ${nextPhase} passes verification, update \`${paths.handoffPath}\` for Phase ${nextPhase + 1} and run \`ctxu8 agy fork next ${manifest.groupId}\` (never run plan-edit and spawn in parallel).`
      : `3. This is the final phase (${nextPhase}/${manifest.totalPhases}). When verification passes, update \`${paths.handoffPath}\` and run \`ctxu8 agy fork close ${manifest.groupId}\`.`,
  );
  if (nextPhase < manifest.totalPhases) {
    lines.push(
      `4. **Early completion short-circuit:** If all planned work, verification, and audits are complete early, proceed directly to final closeout, update \`${paths.handoffPath}\`, and run \`ctxu8 agy fork close ${manifest.groupId}\`.`,
    );
  }
  lines.push(
    `${nextPhase < manifest.totalPhases ? '5' : '4'}. **Report blockers:** If verification fails or you must stop without advancing, run \`ctxu8 agy fork report ${manifest.groupId} --status blocked --summary "<1-line reason>"\` before ending your turn.`,
  );

  if (Array.isArray(steeringNotes) && steeringNotes.length > 0) {
    lines.push(
      '',
      '### Steering Directives (from Origin)',
      ...steeringNotes.map((s) => `- (#${s.seq}${s.targetPhase === 'all' ? ', all phases' : `, Phase ${s.targetPhase}`}) ${s.note}`),
    );
  }

  if (customPrompt) {
    lines.push('', '### Phase Instructions', customPrompt.trim());
  }
  return lines.join('\n');
}

function parseDurationMs(raw) {
  const m = String(raw || '').trim().match(/^(\d+)\s*([smhd])$/i);
  if (!m) {
    throw new Error(`Invalid duration "${raw}". Use formats like 30d, 12h, 45m, or 60s.`);
  }
  const value = Number.parseInt(m[1], 10);
  const unit = m[2].toLowerCase();
  const mult = unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  return value * mult;
}

function readOptionalText(inlineText, filePath, label) {
  if (inlineText && filePath) {
    throw new Error(`Provide either --${label} or --${label}-file, not both.`);
  }
  if (filePath) {
    return fs.readFileSync(path.resolve(filePath), 'utf8');
  }
  return inlineText ? String(inlineText) : '';
}

function normalizeSummary(raw, maxChars = 400) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) >= 80 ? Math.trunc(Number(maxChars)) : 400;
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit - 1).trimEnd()}…`;
}

function getExecutionPhases(manifest) {
  return (Array.isArray(manifest?.phases) ? manifest.phases : []).filter((p) => Number(p.phase) >= 1);
}

function computeOriginState(manifest, liveStates = {}) {
  const execPhases = getExecutionPhases(manifest);
  const latest = execPhases.length ? execPhases[execPhases.length - 1] : null;
  const activePhase = latest ? Number(latest.phase) || 0 : 0;

  const stalledPhases = [];
  for (const p of execPhases) {
    const live = p.sessionId ? liveStates[p.sessionId] || null : null;
    if (p.status === 'running' && live === 'RUN_STATE_IDLE') {
      stalledPhases.push({
        phase: Number(p.phase),
        sessionId: p.sessionId,
        reason: 'idle_without_advance',
      });
    } else if (p.status === 'gated' && (p.briefedAt || live === 'RUN_STATE_IDLE')) {
      stalledPhases.push({
        phase: Number(p.phase),
        sessionId: p.sessionId,
        reason: 'awaiting_gate_approval',
      });
    }
  }

  let state = 'plan';
  if (manifest.status === 'completed') {
    state = 'completed';
  } else if (manifest.status === 'aborted') {
    state = 'aborted';
  } else if (manifest.status === 'paused') {
    state = 'paused';
  } else if (!latest) {
    state = 'plan';
  } else if (latest.status === 'blocked' || latest.status === 'failed') {
    state = 'blocked';
  } else if (latest.status === 'waiting' || latest.status === 'gated') {
    state = 'waiting';
  } else if (stalledPhases.some((s) => s.phase === activePhase)) {
    state = 'waiting';
  } else {
    state = 'running';
  }

  return { state, activePhase, stalledPhases };
}

async function syncOriginTitle(manifest, opts, { forkCfg = null, liveStates = {} } = {}) {
  const effectiveCfg = forkCfg || getForkestratorConfig({ configPath: opts.configPath });
  if (effectiveCfg.originTitleStatus === false) return null;
  if (!manifest?.originSessionId || !hasLiveService(opts) || opts.noService) return null;

  const { state, activePhase } = computeOriginState(manifest, liveStates);
  const title = formatOriginStatusTitle({
    totalPhases: manifest.totalPhases,
    title: manifest.title,
    state,
    activePhase,
    includeStatus: state !== 'plan',
  });
  if (!title || manifest.originStatusTitle === title) {
    return title || null;
  }

  try {
    await callConversationService(
      'UpdateConversation',
      {
        conversationId: manifest.originSessionId,
        annotations: { title },
      },
      opts,
    );
    manifest.originStatusTitle = title;
    return title;
  } catch (err) {
    if (opts.strictService) throw err;
    return null;
  }
}

function collectPendingSteering(manifest, phaseNum) {
  const list = Array.isArray(manifest?.steering) ? manifest.steering : [];
  const key = String(phaseNum);
  return list.filter((entry) => {
    if (!entry || entry.expiredAt) return false;
    const delivered = entry.deliveredTo && typeof entry.deliveredTo === 'object' ? entry.deliveredTo : {};
    if (delivered[key]) return false;
    return entry.targetPhase === 'all' || Number(entry.targetPhase) === Number(phaseNum);
  });
}

function expireMissedSteering(manifest, completedPhase, now) {
  const list = Array.isArray(manifest?.steering) ? manifest.steering : [];
  const key = String(completedPhase);
  let changed = false;
  for (const entry of list) {
    if (!entry || entry.expiredAt) continue;
    if (entry.targetPhase === 'all') continue;
    if (Number(entry.targetPhase) !== Number(completedPhase)) continue;
    const delivered = entry.deliveredTo && typeof entry.deliveredTo === 'object' ? entry.deliveredTo : {};
    if (!delivered[key]) {
      entry.expiredAt = now;
      entry.expiredReason = `Phase ${completedPhase} completed before delivery`;
      changed = true;
    }
  }
  return changed;
}

function computeWatchSnapshot(manifest, liveStates = {}) {
  const { state, activePhase, stalledPhases } = computeOriginState(manifest, liveStates);
  const execPhases = getExecutionPhases(manifest);
  const index = execPhases.map((p) => {
    const liveRunState = p.sessionId ? liveStates[p.sessionId] || null : null;
    return {
      phase: Number(p.phase),
      status: p.status || 'unknown',
      liveRunState,
      sessionId: p.sessionId || null,
      link: p.sessionId ? formatConversationUrl(p.sessionId) : null,
      markdownLink: p.sessionId ? `[Phase ${p.phase}](${formatConversationUrl(p.sessionId)})` : null,
      title: p.title || '',
      depth: Number(p.depth) || 0,
      dynamic: Boolean(p.dynamic || Number(p.depth) >= 1),
      expandedByPhase: p.expandedByPhase ?? null,
      commitSha: p.commitSha || null,
      summary: p.summary || null,
      outcome: p.outcome || null,
      briefedAt: p.briefedAt || null,
      approvedAt: p.approvedAt || null,
    };
  });

  const missedSteering = (Array.isArray(manifest.steering) ? manifest.steering : [])
    .filter((s) => s && s.expiredAt)
    .map((s) => ({
      seq: s.seq,
      targetPhase: s.targetPhase,
      note: s.note,
      expiredAt: s.expiredAt,
      expiredReason: s.expiredReason || null,
    }));

  const pendingSteeringCount = (Array.isArray(manifest.steering) ? manifest.steering : []).filter(
    (s) => s && !s.expiredAt && Object.keys(s.deliveredTo || {}).length === 0,
  ).length;

  const fingerprintPayload = {
    status: manifest.status,
    gateMode: manifest.gateMode,
    totalPhases: manifest.totalPhases,
    expansionsCount: Array.isArray(manifest.expansions) ? manifest.expansions.length : 0,
    pauseReason: manifest.pauseReason || null,
    abortReason: manifest.abortReason || null,
    summary: manifest.summary || null,
    state,
    activePhase,
    stalledPhases,
    missedSteeringCount: missedSteering.length,
    pendingSteeringCount,
    phases: index.map((p) => ({
      phase: p.phase,
      status: p.status,
      liveRunState: p.liveRunState,
      sessionId: p.sessionId,
      commitSha: p.commitSha,
      summary: p.summary,
      briefedAt: p.briefedAt,
      approvedAt: p.approvedAt,
    })),
  };

  const cursor = crypto
    .createHash('sha256')
    .update(JSON.stringify(fingerprintPayload))
    .digest('hex')
    .slice(0, 16);

  return {
    cursor,
    done: manifest.status === 'completed' || manifest.status === 'aborted',
    groupStatus: manifest.status,
    state,
    activePhase,
    totalPhases: manifest.totalPhases,
    gateMode: manifest.gateMode,
    expansionsCount: fingerprintPayload.expansionsCount,
    stalledPhases,
    missedSteering,
    pendingSteeringCount,
    summary: manifest.summary || null,
    index,
  };
}

function formatPhaseIndexMarkdown(snapshot, manifest) {
  const lines = [
    `Forkestration: ${manifest.groupId} [${snapshot.groupStatus} / ${snapshot.state}] (${snapshot.index.length}/${snapshot.totalPhases} phases, gate=${snapshot.gateMode})`,
  ];
  if (snapshot.index.length) {
    lines.push('', '| Phase | Status | Link | Commit | Summary |', '|---|---|---|---|---|');
    for (const p of snapshot.index) {
      const dyn = p.dynamic ? ` (sub of P${p.expandedByPhase ?? '?'})` : '';
      const live = p.liveRunState ? ` (${p.liveRunState.replace(/^RUN_STATE_/, '')})` : '';
      const link = p.markdownLink || '(local)';
      const sha = p.commitSha ? `\`${p.commitSha}\`` : '—';
      const sum = p.summary ? p.summary.replace(/\|/g, '\\|') : '—';
      lines.push(`| P${p.phase}${dyn} | ${p.status}${live} | ${link} | ${sha} | ${sum} |`);
    }
  }
  if (snapshot.stalledPhases.length) {
    lines.push(
      '',
      'Attention:',
      ...snapshot.stalledPhases.map((s) => `- Phase ${s.phase}: ${s.reason} (${formatConversationUrl(s.sessionId)})`),
    );
  }
  if (snapshot.missedSteering.length) {
    lines.push(
      '',
      'Missed Steering:',
      ...snapshot.missedSteering.map((m) => `- #${m.seq} (Phase ${m.targetPhase}): ${m.note}`),
    );
  }
  lines.push('', `Cursor: ${snapshot.cursor}`);
  return lines.join('\n');
}

async function handleInit(opts) {
  const env = opts.env || process.env;
  const forkCfg = getForkestratorConfig({ configPath: opts.configPath });
  if (!forkCfg.enabled && !opts.force) {
    throw new Error(
      'Forkestrator is disabled in config (forkestrator.enabled = false). Run "ctxu8 config enable forkestrator.enabled" or pass --force.',
    );
  }
  const baseDir = getForkestratorDir({ baseDir: opts.baseDir, configPath: opts.configPath });

  if (!opts.title) {
    throw new Error('fork init requires --title "<epic title>".');
  }

  const totalPhases = opts.phases ? Math.trunc(Number(opts.phases)) : 3;
  if (!Number.isFinite(totalPhases) || totalPhases < 1) {
    throw new Error('--phases must be a positive integer.');
  }
  if (totalPhases > forkCfg.maxPhases && !opts.force) {
    throw new Error(
      `--phases (${totalPhases}) exceeds configured forkestrator.maxPhases (${forkCfg.maxPhases}). Pass --force or raise forkestrator.maxPhases.`,
    );
  }

  const groupId = opts.group ? sanitizeGroupId(opts.group) : generateGroupId(opts.title);
  const paths = getGroupPaths(baseDir, groupId);
  if (fs.existsSync(paths.manifestPath) && !opts.force) {
    throw new Error(`Forkestration group "${groupId}" already exists at ${paths.groupDir}.`);
  }

  const cfg = resolveServiceConfig(opts);
  const originSessionId = cfg.currentConversationId || null;
  const project = resolveProjectTarget(opts, env);
  const cwd = opts.worktree ? path.resolve(opts.worktree) : opts.cwd || process.cwd();
  const gitInfo = detectGitInfo(cwd, opts.execImpl);
  const gateMode =
    opts.gateMode === 'gated' || opts.gateMode === 'auto' ? opts.gateMode : forkCfg.defaultGateMode;
  const now = isoNow(opts.now);

  fs.mkdirSync(paths.artifactsDir, { recursive: true });
  fs.mkdirSync(paths.sessionsDir, { recursive: true });

  const specContent = opts.specFile
    ? fs.readFileSync(path.resolve(opts.specFile), 'utf8')
    : buildStarterSpec({
        groupId,
        title: opts.title,
        totalPhases,
        worktree: opts.worktree ? path.resolve(opts.worktree) : null,
        branch: opts.branch || gitInfo.branch,
        verify: opts.verify || null,
      });
  const handoffContent = opts.handoffFile
    ? fs.readFileSync(path.resolve(opts.handoffFile), 'utf8')
    : buildStarterHandoff({ groupId, title: opts.title, totalPhases });

  writeTextAtomic(paths.specPath, specContent);
  writeTextAtomic(paths.handoffPath, handoffContent);

  const originTitle = formatPhaseTitle({
    phase: 0,
    totalPhases,
    title: opts.title,
  });

  let stampedOrigin = false;
  if (originSessionId && hasLiveService(opts) && !opts.noService) {
    try {
      await callConversationService(
        'UpdateConversation',
        {
          conversationId: originSessionId,
          annotations: { conversationGroupId: groupId, title: originTitle },
        },
        opts,
      );
      stampedOrigin = true;
    } catch (err) {
      if (opts.strictService) throw err;
    }
  }

  const originPhase = {
    phase: 0,
    sessionId: originSessionId,
    parentSessionId: null,
    title: originTitle,
    model: null,
    depth: 0,
    dynamic: false,
    status: 'running',
    commitSha: gitInfo.commitSha,
    summary: null,
    startedAt: now,
    completedAt: null,
    handoffSnapshot: null,
  };

  const manifest = {
    version: MANIFEST_VERSION,
    groupId,
    title: opts.title,
    projectId: project.id,
    projectName: project.name,
    worktree: opts.worktree ? path.resolve(opts.worktree) : null,
    branch: opts.branch || gitInfo.branch,
    originSessionId,
    gateMode,
    totalPhases,
    maxPhases: forkCfg.maxPhases,
    status: 'active',
    verify: opts.verify || null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    phases: [originPhase],
  };

  writeJsonAtomic(paths.manifestPath, manifest);
  writeJsonAtomic(sessionLedgerPath(paths.sessionsDir, 0, originSessionId || 'origin'), originPhase);

  const lines = [
    `Initialized forkestration group: ${groupId}`,
    `Title:     ${manifest.title}`,
    `Phases:    ${manifest.totalPhases} (gateMode: ${manifest.gateMode})`,
    `Spec:      ${paths.specPath}`,
    `Handoff:   ${paths.handoffPath}`,
    `Sessions:  ${paths.sessionsDir}`,
  ];
  if (originSessionId) {
    lines.push(`Origin:    ${originSessionId}${stampedOrigin ? ' (grouped in AGY)' : ''}`);
  }
  lines.push(`Next:      ctxu8 agy fork next ${groupId}`);

  const result = {
    ok: true,
    groupId,
    stampedOrigin,
    paths,
    manifest,
  };
  emitOutput(opts, lines.join('\n'), result);
  return result;
}

async function handleNext(opts) {
  const env = opts.env || process.env;
  const forkCfg = getForkestratorConfig({ configPath: opts.configPath });
  if (!forkCfg.enabled && !opts.force) {
    throw new Error(
      'Forkestrator is disabled in config (forkestrator.enabled = false). Run "ctxu8 config enable forkestrator.enabled" or pass --force.',
    );
  }
  const baseDir = getForkestratorDir({ baseDir: opts.baseDir, configPath: opts.configPath });
  const cfg = resolveServiceConfig(opts);

  const { groupId, manifest, paths } = resolveGroupRecord(
    baseDir,
    opts.groupId || opts.group || '',
    cfg.currentConversationId,
  );

  if (manifest.status !== 'active' && !opts.force) {
    throw new Error(`Forkestration group "${groupId}" is ${manifest.status}. Pass --force to override.`);
  }

  const phases = Array.isArray(manifest.phases) ? manifest.phases : [];
  const highestPhase = phases.reduce((max, p) => Math.max(max, Number(p.phase) || 0), 0);
  const nextPhase = opts.phase !== undefined ? Math.trunc(Number(opts.phase)) : highestPhase + 1;

  if (!Number.isFinite(nextPhase) || nextPhase < 1) {
    throw new Error(`Invalid target phase "${nextPhase}".`);
  }

  const maxAllowed = Math.min(
    Number(manifest.totalPhases) || forkCfg.maxPhases,
    Number(manifest.maxPhases) || forkCfg.maxPhases,
  );
  if (nextPhase > maxAllowed && !opts.force) {
    throw new Error(
      `Phase ${nextPhase} exceeds chain limit (${maxAllowed} of ${manifest.totalPhases}). Run "ctxu8 agy fork close ${groupId}" instead, or pass --force.`,
    );
  }

  const existingNext = phases.find((p) => Number(p.phase) === nextPhase && p.sessionId);
  if (existingNext && !opts.force) {
    throw new Error(
      `Phase ${nextPhase} was already spawned (conversation ${existingNext.sessionId}). Refusing duplicate spawn without --force.`,
    );
  }

  const worktree = opts.worktree ? path.resolve(opts.worktree) : manifest.worktree || opts.cwd || process.cwd();
  const gitInfo = detectGitInfo(worktree, opts.execImpl);
  if ((forkCfg.requireCleanGit || opts.requireCleanGit) && gitInfo.dirty && !opts.force) {
    throw new Error(
      `Refusing to spawn Phase ${nextPhase}: working tree at "${worktree}" has uncommitted changes. Commit or pass --force.`,
    );
  }

  const now = isoNow(opts.now);
  const prevPhaseNum = nextPhase - 1;
  const prevEntry =
    phases.find((p) => Number(p.phase) === prevPhaseNum) ||
    phases[phases.length - 1] ||
    null;
  const prevSessionId = cfg.currentConversationId || prevEntry?.sessionId || manifest.originSessionId || null;
  const commitSha = opts.commit || gitInfo.commitSha || null;

  // Pre-validate inputs, target project, model, and prompt BEFORE any disk mutations.
  const discoveriesText = readOptionalText(opts.discoveries, opts.discoveriesFile, 'discoveries');
  const customPrompt = readOptionalText(opts.prompt, opts.promptFile, 'prompt');

  const gateMode =
    opts.gateMode === 'gated' || opts.gateMode === 'auto' ? opts.gateMode : manifest.gateMode || forkCfg.defaultGateMode;
  const phaseTitle = formatPhaseTitle({
    phase: nextPhase,
    totalPhases: manifest.totalPhases,
    title: opts.title || manifest.title,
    subtitle: opts.title ? '' : opts.subtitle || '',
  });

  const projectTarget = opts.projectId
    ? resolveProjectTarget(opts, env)
    : { id: manifest.projectId || resolveProjectTarget(opts, env).id, name: manifest.projectName || null };

  const requestedModel = opts.model || (env.AGY_DEFAULT_MODEL || '').trim() || forkCfg.defaultModel;
  const modelHasExplicitThinking =
    /-(?:low|medium|high|xhigh|max)$/i.test(String(requestedModel || '')) ||
    /orchestrator|helium/i.test(String(requestedModel || ''));
  const requestedThinking = opts.thinking || (opts.model || modelHasExplicitThinking ? '' : forkCfg.defaultThinking);
  const resolvedModel =
    requestedModel || requestedThinking
      ? resolveModelSpec(requestedModel, requestedThinking, {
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

  const dynamicMeta = manifest.dynamicPhaseMap?.[String(nextPhase)] || null;
  const isDynamicPhase = Boolean(
    dynamicMeta && (dynamicMeta.dynamic === true || Number(dynamicMeta.depth) >= 1),
  );
  const phaseDepth = isDynamicPhase ? Number(dynamicMeta.depth) || 1 : 0;
  const expandedByPhase =
    isDynamicPhase && dynamicMeta.expandedByPhase !== undefined ? dynamicMeta.expandedByPhase : null;

  const effectiveManifest = {
    ...manifest,
    worktree: opts.worktree ? path.resolve(opts.worktree) : manifest.worktree,
    branch: manifest.branch || gitInfo.branch || null,
  };
  const pendingSteering = collectPendingSteering(manifest, nextPhase);
  const compactSummary = normalizeSummary(opts.summary, forkCfg.maxSummaryChars);
  const fullPrompt = buildNextPhasePrompt({
    manifest: effectiveManifest,
    paths,
    nextPhase,
    prevPhase: prevPhaseNum,
    prevSessionId,
    commitSha,
    customPrompt,
    gateMode,
    depth: phaseDepth,
    dynamic: isDynamicPhase,
    expandedByPhase,
    steeringNotes: pendingSteering,
  });
  if (!String(fullPrompt || '').trim()) {
    throw new Error(`Refusing to spawn Phase ${nextPhase}: generated phase prompt is empty.`);
  }

  const tags = ['forkestrator', `fork:${groupId}`, `phase:${nextPhase}`];
  if (opts.tags?.length) {
    for (const t of opts.tags) {
      if (t && !tags.includes(t)) tags.push(t);
    }
  }

  if (opts.dryRun) {
    const dryRes = {
      ok: true,
      dryRun: true,
      groupId,
      nextPhase,
      gateMode,
      title: phaseTitle,
      projectId: projectTarget.id,
      model: resolvedModel,
      tags,
      prompt: fullPrompt,
    };
    emitOutput(opts, `[dry-run] Would spawn Phase ${nextPhase}/${manifest.totalPhases}: ${phaseTitle}`, dryRes);
    return dryRes;
  }

  // Barrier Step 1: Update living handoff & snapshot BEFORE creating the next conversation.
  if (discoveriesText) {
    const existingHandoff = fs.existsSync(paths.handoffPath)
      ? fs.readFileSync(paths.handoffPath, 'utf8')
      : buildStarterHandoff(manifest);
    const block = [
      '',
      `### Phase ${prevPhaseNum} -> Phase ${nextPhase} Discoveries (${now})`,
      commitSha ? `- **Commit:** \`${commitSha}\`` : null,
      opts.summary ? `- **Summary:** ${opts.summary}` : null,
      '',
      discoveriesText.trim(),
      '',
    ]
      .filter((line) => line !== null)
      .join('\n');
    writeTextAtomic(paths.handoffPath, `${existingHandoff.trimEnd()}\n${block}`);
  }

  let snapshotPath = null;
  if (forkCfg.snapshotHandoff && fs.existsSync(paths.handoffPath)) {
    snapshotPath = sessionSnapshotPath(paths.sessionsDir, prevPhaseNum, prevSessionId || `phase-${prevPhaseNum}`);
    writeTextAtomic(snapshotPath, fs.readFileSync(paths.handoffPath, 'utf8'));
  }

  if (prevEntry) {
    prevEntry.status = 'completed';
    prevEntry.completedAt = prevEntry.completedAt || now;
    if (commitSha) prevEntry.commitSha = commitSha;
    if (compactSummary) prevEntry.summary = compactSummary;
    if (snapshotPath) prevEntry.handoffSnapshot = snapshotPath;
    expireMissedSteering(manifest, prevEntry.phase, now);
    writeJsonAtomic(
      sessionLedgerPath(paths.sessionsDir, prevEntry.phase, prevEntry.sessionId || `phase-${prevEntry.phase}`),
      prevEntry,
    );
  }

  if (pendingSteering.length > 0) {
    const nextKey = String(nextPhase);
    for (const s of pendingSteering) {
      if (!s.deliveredTo || typeof s.deliveredTo !== 'object') s.deliveredTo = {};
      s.deliveredTo[nextKey] = now;
    }
  }

  manifest.updatedAt = now;
  if (opts.worktree) manifest.worktree = path.resolve(opts.worktree);
  if (gitInfo.branch && !manifest.branch) manifest.branch = gitInfo.branch;
  writeJsonAtomic(paths.manifestPath, manifest);

  // Barrier Step 2: Spawn next phase conversation (ALWAYS with a non-empty prompt —
  // gated mode uses Brief & Wait instead of spawning a blank conversation).
  const createPayload = {
    title: phaseTitle,
    tags,
    prompt: [{ text: fullPrompt }],
  };
  if (projectTarget.id) createPayload.projectId = projectTarget.id;
  if (resolvedModel) createPayload.model = resolvedModel;

  const res = await callConversationService('CreateConversation', createPayload, opts);
  let conv = res.conversation || res;

  const nextEntry = {
    phase: nextPhase,
    sessionId: conv.id,
    parentSessionId: prevSessionId,
    title: phaseTitle,
    model: resolvedModel || null,
    gateMode,
    depth: phaseDepth,
    dynamic: isDynamicPhase,
    ...(expandedByPhase !== null ? { expandedByPhase } : {}),
    status: gateMode === 'gated' ? 'gated' : 'spawned',
    commitSha: commitSha,
    summary: null,
    startedAt: null,
    briefedAt: null,
    approvedAt: null,
    spawnedAt: now,
    completedAt: null,
    handoffSnapshot: null,
  };

  const existingIdx = manifest.phases.findIndex((p) => Number(p.phase) === nextPhase);
  if (existingIdx >= 0) {
    manifest.phases[existingIdx] = nextEntry;
  } else {
    manifest.phases.push(nextEntry);
    manifest.phases.sort((a, b) => Number(a.phase) - Number(b.phase));
  }
  manifest.updatedAt = now;

  // Persist manifest + ledger immediately after CreateConversation (before UpdateConversation)
  // so Turn-1 PreInvocation/PreToolUse hooks see the new phase without racing.
  writeJsonAtomic(paths.manifestPath, manifest);
  writeJsonAtomic(sessionLedgerPath(paths.sessionsDir, nextPhase, conv.id), nextEntry);

  if (conv?.id) {
    try {
      const upd = await callConversationService(
        'UpdateConversation',
        { conversationId: conv.id, annotations: { conversationGroupId: groupId } },
        opts,
      );
      conv = upd.conversation || conv;
    } catch (err) {
      if (opts.strictService) throw err;
    }
  }

  const originTitleUpdated = await syncOriginTitle(manifest, opts, { forkCfg });
  if (originTitleUpdated) {
    writeJsonAtomic(paths.manifestPath, manifest);
  }

  const url = formatConversationUrl(conv.id);
  const markdownLink = formatConversationLink(conv, phaseTitle);

  const lines = [
    `Spawned Phase ${nextPhase}/${manifest.totalPhases} (${gateMode}): ${phaseTitle}`,
    `Group:   ${groupId}`,
    `Link:    ${markdownLink}`,
    `Model:   ${resolvedModel || '(default)'}`,
    `Handoff: ${paths.handoffPath}`,
  ];
  if (gateMode === 'gated') {
    lines.push(
      `Gated:   Brief & Wait — Phase ${nextPhase} will summarize handoff.md in chat and pause for human approval before executing.`,
    );
  }

  const result = {
    ok: true,
    groupId,
    phase: nextPhase,
    totalPhases: manifest.totalPhases,
    gateMode,
    conversationId: conv.id,
    url,
    markdownLink,
    model: resolvedModel || null,
    snapshotPath,
    paths,
    manifest,
  };
  emitOutput(opts, lines.join('\n'), result);
  return result;
}

async function handleExpand(opts) {
  const forkCfg = getForkestratorConfig({ configPath: opts.configPath });
  if (!forkCfg.enabled && !opts.force) {
    throw new Error(
      'Forkestrator is disabled in config (forkestrator.enabled = false). Run "ctxu8 config enable forkestrator.enabled" or pass --force.',
    );
  }

  const rawAdd = opts.add;
  const parsedAdd = Number(rawAdd);
  if (rawAdd === undefined || rawAdd === '' || !Number.isFinite(parsedAdd) || parsedAdd < 1 || !Number.isInteger(parsedAdd)) {
    throw new Error('fork expand requires --add <N> (positive integer; alias: --subphases <N>).');
  }
  const addCount = Math.trunc(parsedAdd);

  const baseDir = getForkestratorDir({ baseDir: opts.baseDir, configPath: opts.configPath });
  const cfg = resolveServiceConfig(opts);
  const { groupId, manifest, paths } = resolveGroupRecord(
    baseDir,
    opts.groupId || opts.group || '',
    cfg.currentConversationId,
  );

  if (manifest.status !== 'active' && !opts.force) {
    throw new Error(`Forkestration group "${groupId}" is ${manifest.status}. Pass --force to override.`);
  }

  const phases = Array.isArray(manifest.phases) ? manifest.phases : [];
  let callerEntry = null;
  let callerPhaseNum = 0;

  if (cfg.currentConversationId) {
    callerEntry = phases.find((p) => p.sessionId && p.sessionId === cfg.currentConversationId) || null;
  }
  if (callerEntry) {
    callerPhaseNum = Number(callerEntry.phase) || 0;
  } else if (opts.fromPhase !== undefined && opts.fromPhase !== '') {
    const parsedFrom = Number(opts.fromPhase);
    if (!Number.isFinite(parsedFrom) || parsedFrom < 0 || !Number.isInteger(parsedFrom)) {
      throw new Error(`Invalid --from-phase "${opts.fromPhase}". Expected a non-negative integer.`);
    }
    callerPhaseNum = Math.trunc(parsedFrom);
    callerEntry = phases.find((p) => Number(p.phase) === callerPhaseNum) || null;
  } else if (phases.length > 0) {
    callerEntry = phases.reduce(
      (best, p) => ((Number(p.phase) || 0) >= (Number(best.phase) || 0) ? p : best),
      phases[0],
    );
    callerPhaseNum = Number(callerEntry.phase) || 0;
  }

  const dynamicMap =
    manifest.dynamicPhaseMap &&
    typeof manifest.dynamicPhaseMap === 'object' &&
    !Array.isArray(manifest.dynamicPhaseMap)
      ? { ...manifest.dynamicPhaseMap }
      : {};
  const callerDynamicMeta = dynamicMap[String(callerPhaseNum)] || null;
  const callerDepth = Number.isFinite(Number(callerEntry?.depth))
    ? Number(callerEntry.depth)
    : Number.isFinite(Number(callerDynamicMeta?.depth))
      ? Number(callerDynamicMeta.depth)
      : 0;
  const callerIsDynamic =
    callerEntry?.dynamic === true || callerDynamicMeta?.dynamic === true || callerDepth >= 1;

  if ((callerDepth >= 1 || callerIsDynamic) && !opts.force) {
    throw new Error(
      `Refusing recursive expansion from Phase ${callerPhaseNum} (depth=${callerDepth || 1}): dynamically created phases cannot expand further. Pass --force to override.`,
    );
  }

  const alreadyExpandedByCaller = Object.values(dynamicMap).filter(
    (meta) => meta && Number(meta.expandedByPhase) === callerPhaseNum,
  ).length;
  if (alreadyExpandedByCaller + addCount > forkCfg.maxExpansionsPerPhase && !opts.force) {
    throw new Error(
      `Expanding Phase ${callerPhaseNum} by ${addCount} would reach ${alreadyExpandedByCaller + addCount} dynamic sub-phases, exceeding maxExpansionsPerPhase (${forkCfg.maxExpansionsPerPhase}). Pass --force to override.`,
    );
  }

  const totalDynamicPhases = Object.keys(dynamicMap).length;
  if (totalDynamicPhases + addCount > forkCfg.maxDynamicPhases && !opts.force) {
    throw new Error(
      `Adding ${addCount} dynamic sub-phase(s) would reach ${totalDynamicPhases + addCount} total dynamic phases, exceeding maxDynamicPhases (${forkCfg.maxDynamicPhases}). Pass --force to override.`,
    );
  }

  const currentTotal = Number(manifest.totalPhases) || 0;
  const effectiveMaxPhases =
    Number.isFinite(Number(manifest.maxPhases)) && Number(manifest.maxPhases) >= 1
      ? Math.trunc(Number(manifest.maxPhases))
      : forkCfg.maxPhases;
  if (currentTotal + addCount > effectiveMaxPhases && !opts.force) {
    throw new Error(
      `Expanding totalPhases from ${currentTotal} by ${addCount} (${currentTotal + addCount}) exceeds maxPhases (${effectiveMaxPhases}). Pass --force to override.`,
    );
  }

  const now = isoNow(opts.now);
  const reason = typeof opts.reason === 'string' && opts.reason.trim() ? opts.reason.trim() : null;
  const highestSpawned = phases.reduce((max, p) => Math.max(max, Number(p.phase) || 0), 0);
  const allocatedPhases = [];
  let candidate = highestSpawned + 1;
  while (allocatedPhases.length < addCount) {
    if (!dynamicMap[String(candidate)]) {
      dynamicMap[String(candidate)] = {
        depth: 1,
        dynamic: true,
        expandedByPhase: callerPhaseNum,
        reason,
        at: now,
      };
      allocatedPhases.push(candidate);
    }
    candidate += 1;
  }

  const expansions = Array.isArray(manifest.expansions) ? [...manifest.expansions] : [];
  const expansionRecord = {
    at: now,
    byPhase: callerPhaseNum,
    bySessionId: cfg.currentConversationId || callerEntry?.sessionId || null,
    added: addCount,
    allocatedPhases,
    previousTotalPhases: currentTotal,
    newTotalPhases: currentTotal + addCount,
    reason,
    forced: Boolean(opts.force),
  };
  expansions.push(expansionRecord);

  manifest.totalPhases = currentTotal + addCount;
  if (opts.force && manifest.totalPhases > effectiveMaxPhases) {
    manifest.maxPhases = manifest.totalPhases;
  }
  manifest.dynamicPhaseMap = dynamicMap;
  manifest.expansions = expansions;
  manifest.updatedAt = now;

  await syncOriginTitle(manifest, opts, { forkCfg });
  writeJsonAtomic(paths.manifestPath, manifest);

  const existingHandoff = fs.existsSync(paths.handoffPath)
    ? fs.readFileSync(paths.handoffPath, 'utf8')
    : buildStarterHandoff(manifest);
  const handoffNote = [
    '',
    `### Dynamic Expansion (+${addCount} -> ${manifest.totalPhases} total phases, ${now})`,
    `- **Expanded By:** Phase ${callerPhaseNum}`,
    `- **Dynamic Slots (depth=1, non-recursive):** Phases ${allocatedPhases.join(', ')}`,
    reason ? `- **Reason:** ${reason}` : null,
    '',
  ]
    .filter((line) => line !== null)
    .join('\n');
  writeTextAtomic(paths.handoffPath, `${existingHandoff.trimEnd()}\n${handoffNote}`);

  const lines = [
    `Expanded forkestration group: ${groupId}`,
    `Expanded By:   Phase ${callerPhaseNum}`,
    `Added:         +${addCount} dynamic sub-phase(s) (slots: ${allocatedPhases.join(', ')}; depth=1, non-recursive)`,
    `Total Phases:  ${currentTotal} -> ${manifest.totalPhases} (dynamic: ${Object.keys(dynamicMap).length}/${forkCfg.maxDynamicPhases}, max: ${manifest.maxPhases || effectiveMaxPhases})`,
  ];
  if (reason) lines.push(`Reason:        ${reason}`);

  const result = {
    ok: true,
    groupId,
    expandedByPhase: callerPhaseNum,
    added: addCount,
    allocatedPhases,
    previousTotalPhases: currentTotal,
    totalPhases: manifest.totalPhases,
    dynamicPhasesCount: Object.keys(dynamicMap).length,
    reason,
    expansion: expansionRecord,
    paths,
    manifest,
  };
  emitOutput(opts, lines.join('\n'), result);
  return result;
}

async function handleStatus(opts) {
  const baseDir = getForkestratorDir({ baseDir: opts.baseDir, configPath: opts.configPath });
  const cfg = resolveServiceConfig(opts);
  const { groupId, manifest, paths } = resolveGroupRecord(
    baseDir,
    opts.groupId || opts.group || '',
    cfg.currentConversationId,
  );

  const liveStates = {};
  if (opts.live && hasLiveService(opts)) {
    for (const p of manifest.phases || []) {
      if (!p.sessionId) continue;
      try {
        const res = await callConversationService('GetConversation', { conversationId: p.sessionId }, opts);
        const conv = res.conversation || res;
        liveStates[p.sessionId] = conv.state?.runState || null;
      } catch {
        liveStates[p.sessionId] = null;
      }
    }
  }

  const rows = (manifest.phases || []).map((p) => {
    const live = p.sessionId && liveStates[p.sessionId] ? ` [${liveStates[p.sessionId]}]` : '';
    const link = p.sessionId ? `conversation://${p.sessionId}` : '(local)';
    const sha = p.commitSha ? ` @${p.commitSha}` : '';
    const dyn = p.dynamic || Number(p.depth) >= 1 ? ` [depth=1 from P${p.expandedByPhase ?? '?'}]` : '';
    const sum = p.summary ? `\n      Summary: ${p.summary}` : '';
    return `  ${padPhase(p.phase)}  ${String(p.status || 'unknown').padEnd(10)}${live}${dyn}  ${p.title || ''}${sha}\n      ${link}${sum}`;
  });

  const execCount = getExecutionPhases(manifest).length;
  const snapshot = computeWatchSnapshot(manifest, liveStates);
  const text = [
    `Forkestration: ${groupId} [${manifest.status}]`,
    `Title:         ${manifest.title}`,
    `Phases:        ${execCount}/${manifest.totalPhases} execution phases (${(manifest.phases || []).length} total incl. origin; gateMode: ${manifest.gateMode})`,
    `Spec:          ${paths.specPath}`,
    `Handoff:       ${paths.handoffPath}`,
    ...(manifest.pauseReason ? [`Pause Reason:  ${manifest.pauseReason}${manifest.pauseHard ? ' (hard)' : ''}`] : []),
    ...(manifest.abortReason ? [`Abort Reason:  ${manifest.abortReason}`] : []),
    ...(snapshot.pendingSteeringCount ? [`Steering:      ${snapshot.pendingSteeringCount} pending`] : []),
    ...(snapshot.missedSteering.length ? [`Missed Steer:  ${snapshot.missedSteering.length}`] : []),
    '',
    'Sessions:',
    ...(rows.length ? rows : ['  (none)']),
  ].join('\n');

  const result = { ok: true, groupId, paths, manifest, liveStates, snapshot };
  emitOutput(opts, text, result);
  return result;
}

async function handleList(opts) {
  const baseDir = getForkestratorDir({ baseDir: opts.baseDir, configPath: opts.configPath });
  const statusFilter = (opts.status || 'all').toLowerCase();
  let items = loadAllManifests(baseDir);
  if (statusFilter !== 'all') {
    items = items.filter((item) => String(item.manifest.status || '').toLowerCase() === statusFilter);
  }
  const limit = opts.limit ? Math.max(1, Math.trunc(Number(opts.limit))) : 50;
  items = items.slice(0, limit);

  const lines = items.length
    ? items.map((item) => {
        const m = item.manifest;
        const count = Array.isArray(m.phases) ? m.phases.length : 0;
        return `${m.groupId}  [${m.status}]  ${count}/${m.totalPhases}  ${m.title}  (${m.updatedAt || ''})`;
      })
    : ['(no forkestration groups found)'];

  const result = {
    ok: true,
    count: items.length,
    groups: items.map((item) => ({
      groupId: item.groupId,
      title: item.manifest.title,
      status: item.manifest.status,
      totalPhases: item.manifest.totalPhases,
      recordedPhases: Array.isArray(item.manifest.phases) ? item.manifest.phases.length : 0,
      updatedAt: item.manifest.updatedAt,
      paths: item.paths,
    })),
  };
  emitOutput(opts, lines.join('\n'), result);
  return result;
}

async function handleSearch(opts) {
  const query = String(opts.query || '').trim();
  if (!query) {
    throw new Error('fork search requires a <query> string.');
  }
  const needle = query.toLowerCase();
  const baseDir = getForkestratorDir({ baseDir: opts.baseDir, configPath: opts.configPath });
  const items = loadAllManifests(baseDir);
  const matches = [];

  for (const item of items) {
    const hits = [];
    const m = item.manifest;
    if (
      String(m.groupId || '').toLowerCase().includes(needle) ||
      String(m.title || '').toLowerCase().includes(needle) ||
      String(m.branch || '').toLowerCase().includes(needle)
    ) {
      hits.push({ file: item.paths.manifestPath, line: 1, snippet: `${m.groupId}: ${m.title}` });
    }

    if (fs.existsSync(item.paths.artifactsDir)) {
      let files = [];
      try {
        files = fs.readdirSync(item.paths.artifactsDir).filter((f) => f.endsWith('.md'));
      } catch {}
      for (const file of files) {
        const fullPath = path.join(item.paths.artifactsDir, file);
        let content = '';
        try {
          content = fs.readFileSync(fullPath, 'utf8');
        } catch {
          continue;
        }
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(needle)) {
            hits.push({ file: fullPath, line: i + 1, snippet: lines[i].trim().slice(0, 140) });
            if (hits.length >= 6) break;
          }
        }
      }
    }

    if (hits.length) {
      matches.push({
        groupId: m.groupId,
        title: m.title,
        status: m.status,
        updatedAt: m.updatedAt,
        hits,
      });
    }
  }

  const lines = matches.length
    ? matches.flatMap((m) => [
        `${m.groupId} [${m.status}] — ${m.title}`,
        ...m.hits.map((h) => `  ${h.file}:${h.line}  ${h.snippet}`),
      ])
    : [`No forkestration groups matched "${query}".`];

  const result = { ok: true, query, count: matches.length, matches };
  emitOutput(opts, lines.join('\n'), result);
  return result;
}

async function handleClose(opts) {
  const forkCfg = getForkestratorConfig({ configPath: opts.configPath });
  const baseDir = getForkestratorDir({ baseDir: opts.baseDir, configPath: opts.configPath });
  const cfg = resolveServiceConfig(opts);
  const { groupId, manifest, paths } = resolveGroupRecord(
    baseDir,
    opts.groupId || opts.group || '',
    cfg.currentConversationId,
  );

  const now = isoNow(opts.now);
  const worktree = manifest.worktree || opts.cwd || process.cwd();
  const gitInfo = detectGitInfo(worktree, opts.execImpl);

  const commitSha = opts.commit || gitInfo.commitSha || null;
  const closingPhases = (manifest.phases || []).filter(
    (p) => p.status === 'running' || p.status === 'spawned' || p.status === 'gated',
  );
  const highestClosingPhase = closingPhases.reduce(
    (max, p) => Math.max(max, Number(p.phase) || 0),
    -1,
  );

  const compactSummary = normalizeSummary(opts.summary, forkCfg.maxSummaryChars);
  for (const p of closingPhases) {
    p.status = 'completed';
    p.completedAt = p.completedAt || now;
    if (commitSha && (Number(p.phase) === highestClosingPhase || !p.commitSha)) {
      p.commitSha = commitSha;
    }
    if (compactSummary && !p.summary) p.summary = compactSummary;
    expireMissedSteering(manifest, p.phase, now);
    writeJsonAtomic(
      sessionLedgerPath(paths.sessionsDir, p.phase, p.sessionId || `phase-${p.phase}`),
      p,
    );
  }

  manifest.status = 'completed';
  manifest.completedAt = now;
  manifest.updatedAt = now;
  if (compactSummary) manifest.summary = compactSummary;
  await syncOriginTitle(manifest, opts, { forkCfg });
  writeJsonAtomic(paths.manifestPath, manifest);

  const shouldArchive = opts.archive === true || (opts.archive !== false && forkCfg.autoArchiveOnClose);
  const stampMode =
    opts.stamp === false
      ? ''
      : typeof opts.stamp === 'string' && opts.stamp
        ? normalizeStampMode(opts.stamp, 'range', { strict: true })
        : opts.stamp === true || forkCfg.stampTitlesOnClose
          ? 'range'
          : '';
  const shouldStamp = Boolean(stampMode && stampMode !== 'off');
  const archived = [];
  const stamped = [];
  if ((shouldArchive || shouldStamp) && hasLiveService(opts) && !opts.noService) {
    for (const p of manifest.phases || []) {
      if (!p.sessionId) continue;
      try {
        const annotations = {};
        let conv = null;
        if (shouldStamp || shouldArchive) {
          try {
            conv = await callConversationService('GetConversation', { conversationId: p.sessionId }, opts);
          } catch {}
        }
        if (shouldStamp) {
          const isOrigin = Number(p.phase) === 0 || (manifest.originSessionId && p.sessionId === manifest.originSessionId);
          const base = String(
            (isOrigin && manifest.originStatusTitle) ||
              conv?.annotations?.title ||
              conv?.state?.summary ||
              p.title ||
              manifest.title ||
              '',
          ).trim();
          const stampedTitle = formatStampedTitle(base, {
            createTime: conv?.metadata?.createTime || p.startedAt || manifest.createdAt,
            updateTime: conv?.state?.updateTime || p.completedAt || now,
            mode: stampMode,
            now,
          });
          if (stampedTitle) {
            annotations.title = stampedTitle;
          }
        }
        if (shouldArchive && (!conv?.annotations?.pinned || opts.force)) {
          annotations.archived = true;
        }
        if (Object.keys(annotations).length > 0) {
          await callConversationService(
            'UpdateConversation',
            { conversationId: p.sessionId, annotations },
            opts,
          );
          if (annotations.archived) archived.push(p.sessionId);
          if (annotations.title) stamped.push({ sessionId: p.sessionId, title: annotations.title });
        }
      } catch {}
    }
  }

  const lines = [
    `Closed forkestration group: ${groupId}`,
    `Status:    completed (artifacts preserved at ${paths.groupDir})`,
    `Phases:    ${(manifest.phases || []).length}/${manifest.totalPhases}`,
  ];
  if (stamped.length) {
    lines.push(`Stamped:   ${stamped.length} AGY conversation(s) (${stampMode})`);
  }
  if (archived.length) {
    lines.push(`Archived:  ${archived.length} AGY conversation(s)`);
  }

  const result = { ok: true, groupId, archived, stamped, paths, manifest };
  emitOutput(opts, lines.join('\n'), result);
  return result;
}

async function handlePrune(opts) {
  const baseDir = getForkestratorDir({ baseDir: opts.baseDir, configPath: opts.configPath });
  const nowMs =
    opts.now instanceof Date ? opts.now.getTime() : typeof opts.now === 'number' ? opts.now : Date.now();
  const all = loadAllManifests(baseDir);

  let targets = [];
  if (opts.groupId || opts.group) {
    const id = sanitizeGroupId(opts.groupId || opts.group);
    const match = all.find((item) => item.groupId === id);
    if (!match) throw new Error(`Forkestration group "${id}" not found.`);
    if (match.manifest.status === 'active' && !opts.force) {
      throw new Error(`Group "${id}" is still active. Close it first or pass --force.`);
    }
    targets = [match];
  } else if (opts.olderThan) {
    const cutoffMs = nowMs - parseDurationMs(opts.olderThan);
    const completedOnly = opts.all !== true;
    targets = all.filter((item) => {
      if (completedOnly && item.manifest.status !== 'completed') return false;
      const ts = Date.parse(item.manifest.completedAt || item.manifest.updatedAt || item.manifest.createdAt || '');
      return Number.isFinite(ts) && ts <= cutoffMs;
    });
  } else {
    throw new Error('fork prune requires either --group <id> or --older-than <Nd|Nh>.');
  }

  const removed = [];
  for (const item of targets) {
    if (!opts.dryRun) {
      fs.rmSync(item.paths.groupDir, { recursive: true, force: true });
    }
    removed.push({ groupId: item.groupId, title: item.manifest.title, dir: item.paths.groupDir });
  }

  const lines = removed.length
    ? removed.map((r) => `${opts.dryRun ? '[dry-run] Would prune' : 'Pruned'}: ${r.groupId} (${r.dir})`)
    : ['No forkestration groups matched prune criteria.'];

  const result = { ok: true, dryRun: Boolean(opts.dryRun), count: removed.length, removed };
  emitOutput(opts, lines.join('\n'), result);
  return result;
}

async function handleReport(opts) {
  const forkCfg = getForkestratorConfig({ configPath: opts.configPath });
  const baseDir = getForkestratorDir({ baseDir: opts.baseDir, configPath: opts.configPath });
  const cfg = resolveServiceConfig(opts);
  const { groupId, manifest, paths } = resolveGroupRecord(
    baseDir,
    opts.groupId || opts.group || '',
    cfg.currentConversationId,
  );

  const statusVal = String(opts.status || '').trim().toLowerCase();
  if (!statusVal || !VALID_REPORT_STATUSES.has(statusVal)) {
    throw new Error(
      `fork report requires --status <${[...VALID_REPORT_STATUSES].join('|')}>.`,
    );
  }

  const phases = Array.isArray(manifest.phases) ? manifest.phases : [];
  let target = null;
  if (opts.phase !== undefined && opts.phase !== '') {
    const pNum = Math.trunc(Number(opts.phase));
    if (!Number.isFinite(pNum) || pNum < 0) throw new Error(`Invalid --phase "${opts.phase}".`);
    target = phases.find((p) => Number(p.phase) === pNum) || null;
  } else if (cfg.currentConversationId) {
    target = phases.find((p) => p.sessionId === cfg.currentConversationId) || null;
  }
  if (!target) {
    const execPhases = getExecutionPhases(manifest);
    target = execPhases.length ? execPhases[execPhases.length - 1] : phases[phases.length - 1] || null;
  }
  if (!target) {
    throw new Error(`No phase found to report status for group "${groupId}".`);
  }

  const now = isoNow(opts.now);
  const compactSummary = normalizeSummary(opts.summary, forkCfg.maxSummaryChars);
  target.status = statusVal;
  if (compactSummary) target.summary = compactSummary;
  if (opts.outcome) target.outcome = String(opts.outcome).trim();
  if (opts.commit) target.commitSha = String(opts.commit).trim();
  target.reportedAt = now;
  if (statusVal === 'completed') {
    target.completedAt = target.completedAt || now;
    expireMissedSteering(manifest, target.phase, now);
  }
  manifest.updatedAt = now;

  writeJsonAtomic(
    sessionLedgerPath(paths.sessionsDir, target.phase, target.sessionId || `phase-${target.phase}`),
    target,
  );
  await syncOriginTitle(manifest, opts, { forkCfg });
  writeJsonAtomic(paths.manifestPath, manifest);

  const lines = [
    `Reported Phase ${target.phase}/${manifest.totalPhases} -> ${statusVal} (${groupId})`,
    ...(compactSummary ? [`Summary: ${compactSummary}`] : []),
  ];
  const result = { ok: true, groupId, phase: target.phase, status: statusVal, summary: target.summary, paths, manifest };
  emitOutput(opts, lines.join('\n'), result);
  return result;
}

async function handlePause(opts) {
  const forkCfg = getForkestratorConfig({ configPath: opts.configPath });
  const baseDir = getForkestratorDir({ baseDir: opts.baseDir, configPath: opts.configPath });
  const cfg = resolveServiceConfig(opts);
  const { groupId, manifest, paths } = resolveGroupRecord(
    baseDir,
    opts.groupId || opts.group || '',
    cfg.currentConversationId,
  );

  if (manifest.status === 'completed' || manifest.status === 'aborted') {
    throw new Error(`Cannot pause group "${groupId}": status is already ${manifest.status}.`);
  }

  const now = isoNow(opts.now);
  manifest.status = 'paused';
  manifest.pauseHard = Boolean(opts.hard);
  manifest.pauseReason = opts.reason ? String(opts.reason).trim() : null;
  manifest.pausedAt = now;
  manifest.updatedAt = now;

  await syncOriginTitle(manifest, opts, { forkCfg });
  writeJsonAtomic(paths.manifestPath, manifest);

  const lines = [
    `Paused forkestration group: ${groupId}${manifest.pauseHard ? ' (hard — active phase mutating tools blocked)' : ' (soft — blocks spawning next phase)'}`,
    ...(manifest.pauseReason ? [`Reason: ${manifest.pauseReason}`] : []),
  ];
  const result = {
    ok: true,
    groupId,
    status: manifest.status,
    hard: manifest.pauseHard,
    reason: manifest.pauseReason,
    paths,
    manifest,
  };
  emitOutput(opts, lines.join('\n'), result);
  return result;
}

async function handleResume(opts) {
  const forkCfg = getForkestratorConfig({ configPath: opts.configPath });
  const baseDir = getForkestratorDir({ baseDir: opts.baseDir, configPath: opts.configPath });
  const cfg = resolveServiceConfig(opts);
  const { groupId, manifest, paths } = resolveGroupRecord(
    baseDir,
    opts.groupId || opts.group || '',
    cfg.currentConversationId,
  );

  if (manifest.status !== 'paused' && !opts.force) {
    throw new Error(`Group "${groupId}" is ${manifest.status}, not paused. Pass --force to override.`);
  }

  const now = isoNow(opts.now);
  manifest.status = 'active';
  manifest.pauseHard = false;
  manifest.pauseReason = null;
  manifest.resumedAt = now;
  manifest.updatedAt = now;

  await syncOriginTitle(manifest, opts, { forkCfg });
  writeJsonAtomic(paths.manifestPath, manifest);

  const result = { ok: true, groupId, status: manifest.status, paths, manifest };
  emitOutput(opts, `Resumed forkestration group: ${groupId}`, result);
  return result;
}

async function handleAbort(opts) {
  const forkCfg = getForkestratorConfig({ configPath: opts.configPath });
  const baseDir = getForkestratorDir({ baseDir: opts.baseDir, configPath: opts.configPath });
  const cfg = resolveServiceConfig(opts);
  const { groupId, manifest, paths } = resolveGroupRecord(
    baseDir,
    opts.groupId || opts.group || '',
    cfg.currentConversationId,
  );

  const now = isoNow(opts.now);
  manifest.status = 'aborted';
  manifest.abortReason = opts.reason ? String(opts.reason).trim() : null;
  manifest.completedAt = now;
  manifest.updatedAt = now;

  await syncOriginTitle(manifest, opts, { forkCfg });
  writeJsonAtomic(paths.manifestPath, manifest);

  const lines = [
    `Aborted forkestration group: ${groupId}`,
    ...(manifest.abortReason ? [`Reason: ${manifest.abortReason}`] : []),
  ];
  const result = { ok: true, groupId, status: manifest.status, reason: manifest.abortReason, paths, manifest };
  emitOutput(opts, lines.join('\n'), result);
  return result;
}

async function handleGate(opts) {
  const forkCfg = getForkestratorConfig({ configPath: opts.configPath });
  const baseDir = getForkestratorDir({ baseDir: opts.baseDir, configPath: opts.configPath });
  const cfg = resolveServiceConfig(opts);
  const { groupId, manifest, paths } = resolveGroupRecord(
    baseDir,
    opts.groupId || opts.group || '',
    cfg.currentConversationId,
  );

  const nextGate = String(opts.gateMode || '').trim().toLowerCase();
  if (nextGate !== 'auto' && nextGate !== 'gated') {
    throw new Error('fork gate requires a gate mode: "auto" or "gated".');
  }

  const prevGate = manifest.gateMode || 'auto';
  manifest.gateMode = nextGate;
  manifest.updatedAt = isoNow(opts.now);

  await syncOriginTitle(manifest, opts, { forkCfg });
  writeJsonAtomic(paths.manifestPath, manifest);

  const result = { ok: true, groupId, previousGateMode: prevGate, gateMode: nextGate, paths, manifest };
  emitOutput(opts, `Updated gateMode for ${groupId}: ${prevGate} -> ${nextGate}`, result);
  return result;
}

async function handleSteer(opts) {
  const baseDir = getForkestratorDir({ baseDir: opts.baseDir, configPath: opts.configPath });
  const cfg = resolveServiceConfig(opts);
  const { groupId, manifest, paths } = resolveGroupRecord(
    baseDir,
    opts.groupId || opts.group || '',
    cfg.currentConversationId,
  );

  if (manifest.status === 'completed' || manifest.status === 'aborted') {
    throw new Error(`Cannot steer group "${groupId}": status is ${manifest.status}.`);
  }

  const noteText = readOptionalText(opts.note, opts.noteFile, 'note').trim();
  if (!noteText) {
    throw new Error('fork steer requires --note "<directive>" or --note-file <path>.');
  }

  const execPhases = getExecutionPhases(manifest);
  const highestExec = execPhases.reduce((m, p) => Math.max(m, Number(p.phase) || 0), 0);
  const activeExec = [...execPhases].reverse().find((p) => p.status !== 'completed') || null;

  let targetPhase;
  const rawPhase = opts.phase === undefined || opts.phase === null ? '' : String(opts.phase).trim().toLowerCase();
  if (!rawPhase) {
    targetPhase = activeExec ? Number(activeExec.phase) : highestExec + 1;
  } else if (rawPhase === 'all') {
    targetPhase = 'all';
  } else if (rawPhase === 'next') {
    targetPhase = highestExec + 1;
  } else {
    const parsed = Number(rawPhase);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
      throw new Error(`Invalid --phase "${opts.phase}". Use a positive integer, "next", or "all".`);
    }
    targetPhase = parsed;
  }

  if (targetPhase !== 'all') {
    const existing = execPhases.find((p) => Number(p.phase) === targetPhase);
    if (existing && existing.status === 'completed' && !opts.force) {
      throw new Error(
        `Phase ${targetPhase} is already completed. Target a running/upcoming phase (e.g. --phase ${highestExec + 1} or --phase all) or pass --force.`,
      );
    }
  }

  const now = isoNow(opts.now);
  const steering = Array.isArray(manifest.steering) ? [...manifest.steering] : [];
  const nextSeq = steering.reduce((max, s) => Math.max(max, Number(s?.seq) || 0), 0) + 1;
  const entry = {
    seq: nextSeq,
    targetPhase,
    note: noteText,
    createdAt: now,
    deliveredTo: {},
    expiredAt: null,
  };
  steering.push(entry);
  manifest.steering = steering;
  manifest.updatedAt = now;
  writeJsonAtomic(paths.manifestPath, manifest);

  const targetLabel = targetPhase === 'all' ? 'all remaining phases' : `Phase ${targetPhase}`;
  const result = { ok: true, groupId, steering: entry, paths, manifest };
  emitOutput(opts, `Queued steering #${nextSeq} for ${groupId} (${targetLabel}): ${noteText}`, result);
  return result;
}

async function fetchLiveStates(manifest, opts) {
  const liveStates = {};
  if (!opts.live || !hasLiveService(opts) || opts.noService) return liveStates;
  for (const p of manifest.phases || []) {
    if (!p.sessionId || Number(p.phase) === 0) continue;
    if (p.status === 'completed') continue;
    try {
      const res = await callConversationService('GetConversation', { conversationId: p.sessionId }, opts);
      const conv = res.conversation || res;
      liveStates[p.sessionId] = conv.state?.runState || null;
    } catch {
      liveStates[p.sessionId] = null;
    }
  }
  return liveStates;
}

async function handleWatch(opts) {
  const forkCfg = getForkestratorConfig({ configPath: opts.configPath });
  const baseDir = getForkestratorDir({ baseDir: opts.baseDir, configPath: opts.configPath });
  const cfg = resolveServiceConfig(opts);

  const resolvedInitial = resolveGroupRecord(
    baseDir,
    opts.groupId || opts.group || '',
    cfg.currentConversationId,
  );
  const { groupId, paths } = resolvedInitial;

  const intervalSec = opts.interval !== undefined && opts.interval !== ''
    ? Math.max(1, Number(opts.interval) || forkCfg.watchIntervalSeconds)
    : forkCfg.watchIntervalSeconds;
  const timeoutMs = opts.timeout !== undefined && opts.timeout !== ''
    ? (/^\d+$/.test(String(opts.timeout).trim())
        ? Number(opts.timeout) * 60_000
        : parseDurationMs(opts.timeout))
    : forkCfg.watchTimeoutMinutes * 60_000;

  const sinceCursor = String(opts.since || '').trim();
  const sleepImpl =
    typeof opts.sleepImpl === 'function'
      ? opts.sleepImpl
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const nowMsImpl = typeof opts.nowMsImpl === 'function' ? opts.nowMsImpl : () => Date.now();
  const startMs = nowMsImpl();

  let polls = 0;
  let manifest = resolvedInitial.manifest;
  let liveStates = {};
  let snapshot = null;
  let timedOut = false;

  while (true) {
    polls += 1;
    manifest = readJsonSafe(paths.manifestPath) || manifest;
    liveStates = await fetchLiveStates(manifest, opts);
    snapshot = computeWatchSnapshot(manifest, liveStates);

    const changed = !sinceCursor || snapshot.cursor !== sinceCursor;
    if (opts.once || changed || snapshot.done) {
      break;
    }

    const elapsed = nowMsImpl() - startMs;
    if (elapsed >= timeoutMs) {
      timedOut = true;
      break;
    }

    const remaining = Math.max(0, timeoutMs - elapsed);
    await sleepImpl(Math.min(intervalSec * 1000, remaining));
  }

  const originTitleUpdated = await syncOriginTitle(manifest, opts, { forkCfg, liveStates });
  if (originTitleUpdated) {
    writeJsonAtomic(paths.manifestPath, manifest);
  }

  const text = timedOut
    ? `[watch timeout after ${polls} poll(s)]\n${formatPhaseIndexMarkdown(snapshot, manifest)}`
    : formatPhaseIndexMarkdown(snapshot, manifest);

  const result = {
    ok: true,
    groupId,
    polls,
    timedOut,
    changed: !sinceCursor || snapshot.cursor !== sinceCursor,
    ...snapshot,
    paths,
  };
  emitOutput(opts, text, result);
  return result;
}

/**
 * Lightweight, synchronous hook helper called from session-guard PreInvocation.
 * Flips a spawned phase matching `conversationId` to `running` on first turn.
 * Always fail-safe (never throws, zero tokens).
 */
export function markForkestratorSessionRunning(conversationId, options = {}) {
  try {
    const id = String(conversationId || '').trim();
    if (!id) return null;
    const baseDir = getForkestratorDir({ baseDir: options.baseDir, configPath: options.configPath });
    if (!fs.existsSync(baseDir)) return null;

    const entries = fs.readdirSync(baseDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const paths = getGroupPaths(baseDir, entry.name);
      const manifest = readJsonSafe(paths.manifestPath);
      if (!manifest || manifest.status !== 'active' || !Array.isArray(manifest.phases)) continue;

      const phase = manifest.phases.find((p) => p.sessionId === id);
      if (!phase) continue;
      if (phase.status !== 'spawned' && phase.status !== 'gated') {
        return { groupId: manifest.groupId, phase: phase.phase, updated: false };
      }

      const now = isoNow(options.now);
      phase.status = 'running';
      phase.startedAt = phase.startedAt || now;
      manifest.updatedAt = now;
      writeJsonAtomic(paths.manifestPath, manifest);
      writeJsonAtomic(sessionLedgerPath(paths.sessionsDir, phase.phase, id), phase);
      return { groupId: manifest.groupId, phase: phase.phase, updated: true };
    }
  } catch {}
  return null;
}

export function parseForkArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  if (!args.length || args[0] === '-h' || args[0] === '--help') {
    return { subaction: null, help: true };
  }

  const subaction = args[0].toLowerCase();
  const rest = args.slice(1);
  if (!VALID_SUBACTIONS.has(subaction)) {
    throw new Error(
      `Unknown fork subcommand "${args[0]}". Expected one of: init, next, expand, watch, report, pause, resume, abort, gate, steer, status, list, search, close, prune.`,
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
    force: false,
    dryRun: false,
    live: false,
    all: false,
    tags: [],
  };

  const valueFlags = {
    '--title': (v) => { opts.title = v; },
    '--subtitle': (v) => { opts.subtitle = v; },
    '--phases': (v) => { opts.phases = v; },
    '--phase': (v) => { opts.phase = v; },
    '--add': (v) => { opts.add = v; },
    '--subphases': (v) => { opts.add = v; },
    '--reason': (v) => { opts.reason = v; },
    '--from-phase': (v) => { opts.fromPhase = v; },
    '--note': (v) => { opts.note = v; },
    '--note-file': (v) => { opts.noteFile = v; },
    '--outcome': (v) => { opts.outcome = v; },
    '--since': (v) => { opts.since = v; },
    '--interval': (v) => { opts.interval = v; },
    '--timeout': (v) => { opts.timeout = v; },
    '--group': (v) => { opts.group = v; },
    '--project': (v) => { opts.projectId = v; },
    '--gate': (v) => { opts.gateMode = v; },
    '--model': (v) => { opts.model = v; },
    '--thinking': (v) => { opts.thinking = v; },
    '--effort': (v) => { opts.thinking = v; },
    '--worktree': (v) => { opts.worktree = v; },
    '--branch': (v) => { opts.branch = v; },
    '--verify': (v) => { opts.verify = v; },
    '--spec-file': (v) => { opts.specFile = v; },
    '--handoff-file': (v) => { opts.handoffFile = v; },
    '--summary': (v) => { opts.summary = v; },
    '--discoveries': (v) => { opts.discoveries = v; },
    '--discoveries-file': (v) => { opts.discoveriesFile = v; },
    '--prompt': (v) => { opts.prompt = v; },
    '--prompt-file': (v) => { opts.promptFile = v; },
    '--commit': (v) => { opts.commit = v; },
    '--status': (v) => { opts.status = v; },
    '--limit': (v) => { opts.limit = v; },
    '--older-than': (v) => { opts.olderThan = v; },
    '--base-dir': (v) => { opts.baseDir = v; },
    '--ls-address': (v) => { opts.lsAddress = v; },
    '--csrf-token': (v) => { opts.csrfToken = v; },
    '--agy-bin': (v) => { opts.agyBin = v; },
    '--tags': (v) => {
      for (const item of String(v).split(',').map((s) => s.trim()).filter(Boolean)) {
        if (!opts.tags.includes(item)) opts.tags.push(item);
      }
    },
  };

  const boolFlags = {
    '--json': () => { opts.json = true; },
    '-q': () => { opts.quiet = true; },
    '--quiet': () => { opts.quiet = true; },
    '--force': () => { opts.force = true; },
    '--dry-run': () => { opts.dryRun = true; },
    '--live': () => { opts.live = true; },
    '--archive': () => { opts.archive = true; },
    '--no-archive': () => { opts.archive = false; },
    '--no-stamp': () => { opts.stamp = false; },
    '--all': () => { opts.all = true; },
    '--require-clean-git': () => { opts.requireCleanGit = true; },
    '--no-service': () => { opts.noService = true; },
    '--hard': () => { opts.hard = true; },
    '--once': () => { opts.once = true; },
    '--watch': () => { opts.watch = true; },
  };

  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--stamp') {
      const next = i + 1 < rest.length ? rest[i + 1] : '';
      if (next && ['range', 'last', 'created', 'off'].includes(next.toLowerCase())) {
        opts.stamp = normalizeStampMode(rest[++i], 'range', { strict: true });
      } else {
        opts.stamp = 'range';
      }
      continue;
    }
    if (arg.startsWith('--stamp=')) {
      opts.stamp = normalizeStampMode(arg.slice('--stamp='.length), 'range', { strict: true });
      continue;
    }
    if (arg in boolFlags) {
      boolFlags[arg]();
      continue;
    }
    if (arg in valueFlags) {
      if (i + 1 >= rest.length) throw new Error(`Option "${arg}" requires a value.`);
      valueFlags[arg](rest[++i]);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    if (arg.startsWith('--') && eqIdx > 2) {
      const k = arg.slice(0, eqIdx);
      const v = arg.slice(eqIdx + 1);
      if (k in valueFlags) {
        valueFlags[k](v);
        continue;
      }
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}". Run "ctxu8 agy fork --help" for usage.`);
    }
    positionals.push(arg);
  }

  if (subaction === 'search') {
    opts.query = positionals.join(' ');
  } else if (subaction === 'gate') {
    if (positionals.length === 1 && ['auto', 'gated'].includes(positionals[0].toLowerCase())) {
      opts.gateMode = positionals[0].toLowerCase();
    } else if (positionals.length >= 2) {
      opts.groupId = positionals[0];
      opts.gateMode = positionals[1].toLowerCase();
    } else if (positionals.length === 1) {
      opts.groupId = positionals[0];
    }
  } else if (positionals.length) {
    opts.groupId = positionals[0];
  }

  return opts;
}

export async function runFork(opts = {}) {
  if (opts.help || !opts.subaction) {
    printForkHelp(opts.subaction || null);
    return { ok: true, help: true };
  }
  const sub = opts.subaction;
  if (sub === 'init') return handleInit(opts);
  if (sub === 'next' || sub === 'spawn') return handleNext(opts);
  if (sub === 'expand') return handleExpand(opts);
  if (sub === 'watch') return handleWatch(opts);
  if (sub === 'report') return handleReport(opts);
  if (sub === 'pause') return handlePause(opts);
  if (sub === 'resume') return handleResume(opts);
  if (sub === 'abort') return handleAbort(opts);
  if (sub === 'gate') return handleGate(opts);
  if (sub === 'steer') return handleSteer(opts);
  if (sub === 'status') return handleStatus(opts);
  if (sub === 'list') return handleList(opts);
  if (sub === 'search') return handleSearch(opts);
  if (sub === 'close') return handleClose(opts);
  if (sub === 'prune') return handlePrune(opts);
  throw new Error(`Unknown fork subcommand "${sub}".`);
}

export function printForkHelp() {
  console.log(`Usage: contextuate agy fork <subcommand> [groupId|query] [options]

Forkestrator: deterministic multi-phase conversation chaining stored under
~/.contextuate/forkestrator/<groupId>/{manifest.json,artifacts/,sessions/}.

Subcommands:
  init                Create a new forkestration group & register Phase 0
                      (--title, --phases, --group, --project, --gate <auto|gated>, --worktree, --branch, --verify)
  next [groupId]      Atomically update handoff + snapshot + spawn next phase conversation
                      (--phase, --subtitle, --model, --thinking, --gate, --summary, --discoveries, --prompt/--prompt-file, --dry-run, --force)
  expand [groupId]    Insert bounded, non-recursive dynamic sub-phases (depth=1) from a static phase
                      (--add <N>|--subphases <N>, --reason "<text>", --from-phase <k>, --force)
  watch [groupId]     Poll manifest (+ optional --live runState) and exit on transition with compact Phase Index
                      (--since <cursor>, --interval <sec>, --timeout <dur>, --live, --once)
  report [groupId]    Report phase status/blocker into manifest.json (--status <running|waiting|blocked|failed|completed>, --summary, --phase)
  pause [groupId]     Pause chain progression (--reason "<text>", --hard to also block active phase mutating tools)
  resume [groupId]    Resume a paused forkestration group
  abort [groupId]     Abort a forkestration group (--reason "<text>")
  gate [groupId] <m>  Switch gateMode mid-flight ("auto" | "gated")
  steer [groupId]     Queue a targeted steering directive (--note "<text>"|--note-file, --phase <N|next|all>)
  status [groupId]    Show ordered phase ledger, summaries, commits, links, and artifact paths (--live)
  list                List forkestration groups (--status <active|completed|all>, --limit)
  search <query>      Search manifests and artifacts across all saved forkestration groups
  close [groupId]     Mark group completed and preserve artifacts (--commit, --summary, --stamp [mode]|--no-stamp, --archive|--no-archive)
  prune               Explicitly delete saved group folders (--group <id> | --older-than <Nd>, --all, --dry-run)

Common Options:
  --json              Emit machine-readable JSON
  -q, --quiet         Suppress stdout output
  -h, --help          Show this help`);
}

export const FORK_SUBCOMMAND = {
  name: 'fork',
  summary: 'Forkestrator: deterministic multi-phase conversation chaining (init, next, expand, status, list, search, close, prune)',
  parseArgs: parseForkArgs,
  run: runFork,
  printHelp: () => printForkHelp(),
};
