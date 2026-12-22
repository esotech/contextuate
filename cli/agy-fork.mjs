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
import { formatPhaseTitle, formatStampedTitle, normalizeStampMode } from './conversation-titles.mjs';
import { getForkestratorConfig, getForkestratorDir } from './runtime-config.mjs';

export { formatPhaseTitle };

const MANIFEST_VERSION = 1;
const VALID_SUBACTIONS = new Set([
  'init',
  'next',
  'spawn',
  'expand',
  'status',
  'list',
  'search',
  'close',
  'prune',
]);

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
    if (opts.summary) prevEntry.summary = opts.summary;
    if (snapshotPath) prevEntry.handoffSnapshot = snapshotPath;
    writeJsonAtomic(
      sessionLedgerPath(paths.sessionsDir, prevEntry.phase, prevEntry.sessionId || `phase-${prevEntry.phase}`),
      prevEntry,
    );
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
    return `  ${padPhase(p.phase)}  ${String(p.status || 'unknown').padEnd(10)}${live}  ${p.title || ''}${sha}\n      ${link}`;
  });

  const text = [
    `Forkestration: ${groupId} [${manifest.status}]`,
    `Title:         ${manifest.title}`,
    `Phases:        ${(manifest.phases || []).length} recorded / ${manifest.totalPhases} planned (gateMode: ${manifest.gateMode})`,
    `Spec:          ${paths.specPath}`,
    `Handoff:       ${paths.handoffPath}`,
    '',
    'Sessions:',
    ...(rows.length ? rows : ['  (none)']),
  ].join('\n');

  const result = { ok: true, groupId, paths, manifest, liveStates };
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

  for (const p of closingPhases) {
    p.status = 'completed';
    p.completedAt = p.completedAt || now;
    if (commitSha && (Number(p.phase) === highestClosingPhase || !p.commitSha)) {
      p.commitSha = commitSha;
    }
    if (opts.summary && !p.summary) p.summary = opts.summary;
    writeJsonAtomic(
      sessionLedgerPath(paths.sessionsDir, p.phase, p.sessionId || `phase-${p.phase}`),
      p,
    );
  }

  manifest.status = 'completed';
  manifest.completedAt = now;
  manifest.updatedAt = now;
  if (opts.summary) manifest.summary = opts.summary;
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
          const base = String(conv?.annotations?.title || conv?.state?.summary || p.title || manifest.title || '').trim();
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
      `Unknown fork subcommand "${args[0]}". Expected one of: init, next, expand, status, list, search, close, prune.`,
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
  status [groupId]    Show ordered phase ledger, commits, links, and artifact paths (--live)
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
