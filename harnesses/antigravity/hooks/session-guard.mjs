#!/usr/bin/env node
/**
 * Antigravity PreInvocation lifecycle hook: prompt-cache & context-budget guard.
 *
 * Contextuate v3 vendor-neutral, zero-dependency Node.js 26 LTS ESM hook.
 * Reads only the head (1 line, <= 8 KB) and tail (<= 64 KB) of `transcriptPath`
 * before the model API call runs on main-thread Turn 1 (`invocationNum == 1`):
 *
 *   1. Stale Prompt-Cache Guard (default: non-blocking nudge; opt-in `block`):
 *      Alerts (or stops BEFORE billing in `block` mode) when a large thread has
 *      sat idle past the implicit KV-cache survival cliff (default: >= 60m idle
 *      @ >= 150k tokens, OR >= 120m idle @ >= 80k tokens; set any threshold to 0
 *      to disable that tier).
 *   2. Context Ceiling Guard (default: non-blocking nudge; opt-in `block`):
 *      Alerts (or stops BEFORE billing in `block` mode) when active context
 *      crosses the ceiling band (default: 250k tokens, then every +100k step).
 *   3. Non-Blocking Context Nudge Banner:
 *      Emits a zero-token inline UI banner (`systemMessage: ""`,
 *      `metadata.user_markdown`) once when crossing the nudge threshold
 *      (default: 180k tokens), without interrupting execution or mutating cache.
 *
 * Overrides & Safety:
 *   - Resend your message (1-shot retry on the same transcript step) to override
 *     a stale-cache or context-ceiling stop.
 *   - Prefix a message with `!force`, `--force`, or `/continue` to skip stops
 *     and record a full +100k cooldown anchored to current context.
 *   - `/compact` and `/btw` ALWAYS pass through unconditionally (state-free).
 *   - Subagents and mid-turn tool loops (`invocationNum > 1`) are skipped.
 *   - Fails open (`{}`) on any unexpected error so work is never wedged.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';

const SILENT_BYPASS_PREFIXES = ['/compact', '/btw', '/handoff'];
const FORCE_OVERRIDE_PREFIXES = ['!force', '--force', '/continue'];
const FORK_PREFIXES = ['!fork', '!handoff'];
const MAX_BLOCKED_PROMPTS = 5;
const HEAD_READ_BYTES = 8192;
const TAIL_READ_WINDOWS = [65536, 262144, 1048576];
const TRANSCRIPT_SCAN_CHUNK_BYTES = 262144;
const TRANSCRIPT_SCAN_MAX_BYTES = 16 * 1024 * 1024;
const MAX_STATE_ENTRIES = 200;
const SUBAGENT_SENDER_RE =
  /sender=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const ORCHESTRATOR_NEGATED_RE =
  /\b(?:without|no|not|never|skip|avoid|don['’]?t)\s+(?:use\s+|using\s+|invoke\s+|invoking\s+)?[`"'(*]*\/?gemini-orchestrator\b[`"')*]*/gi;
const ORCHESTRATOR_RE = /(?<![\w.:/-])\/?gemini-orchestrator(?![\w/-])/i;
const FANOUT_CMD_RE = /(?:^|\s)\/(teamwork|swarm)(?=\s|$)/i;
const CARBON_MODEL_RE = /(?:carbon|gemini-pro-orchestrator(?!-neon))/i;
const CARBON_HIGH_RE = /carbon.*(?:medium|high|xhigh)/i;
const HIGH_BURN_MODEL_RE = /(?:carbon|gemini-pro-orchestrator(?!-neon)|neon.*(?:high|xhigh)|opus.*(?:medium|high|xhigh))/i;
const GUARD_PROTECTED_RE =
  /(?:\.gemini\/config\/(?:scripts\/session-guard\.mjs|scripts\/\.session-guard-state\.json|hooks\.json)|\.contextuate\/(?:config|session-guard)\.json)/i;
const GUARD_PROTECTED_CLI_RE =
  /\b(?:contextuate|ctxu8)(?:\.mjs|\.cmd)?\s+(?:config\b|hooks\s+uninstall\b)/i;
const FORKESTRATOR_HEADER_RE = /\[Forkestrator\s+group=([a-zA-Z0-9._-]+)([^\]]*)\]/;
const FORKESTRATOR_GATE_RE = /\bgate=([a-zA-Z0-9._-]+)/i;
const FORK_GATE_BLOCKED_TOOLS = new Set([
  'write_file',
  'edit_file',
  'run_command',
  'invoke_subagent',
  'swarm',
]);
const AGY_CONV_CREATE_RE =
  /(?:^|[;\n|&`(]\s*)(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?(?:node(?:\.exe)?\s+)?(?:[^\s"'`]*[/\\])?(?:ctxu8|contextuate)(?:\.mjs|\.cmd)?\s+agy\s+conversation\s+create\b/i;
const RAW_CREATE_CONV_URL_RE =
  /(?:^|[;\n|&`(]\s*)(?:curl|wget)\b[\s\S]*?ConversationService\/CreateConversation\b/;

function isCarbonHighModel(modelName) {
  return CARBON_HIGH_RE.test(String(modelName || ''));
}

function isHighBurnModel(modelName) {
  return HIGH_BURN_MODEL_RE.test(String(modelName || ''));
}

function detectFanoutCommand(userInput) {
  const match = FANOUT_CMD_RE.exec(String(userInput || ''));
  return match ? match[1].toLowerCase() : null;
}

function hasOrchestratorInvocation(text) {
  const raw = String(text || '');
  if (!raw || !/gemini-orchestrator/i.test(raw)) return false;
  const cleaned = raw.replace(ORCHESTRATOR_NEGATED_RE, ' ');
  return ORCHESTRATOR_RE.test(cleaned);
}

function defaultStatePath() {
  return path.join(os.homedir(), '.gemini', 'config', 'scripts', '.session-guard-state.json');
}

function defaultConfigPath() {
  const override = (process.env.CONTEXTUATE_CONFIG_PATH || '').trim();
  if (override) return override;
  const rootCfg = path.join(os.homedir(), '.contextuate', 'config.json');
  if (fs.existsSync(rootCfg)) return rootCfg;
  return path.join(os.homedir(), '.contextuate', 'session-guard.json');
}

function loadConfig(configPath) {
  try {
    const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const forkBlock =
        data.forkestrator && typeof data.forkestrator === 'object' && !Array.isArray(data.forkestrator)
          ? data.forkestrator
          : null;
      const forkestratorEnabled = forkBlock ? forkBlock.enabled !== false : true;
      const hookBlock =
        data.hooks &&
        typeof data.hooks === 'object' &&
        data.hooks.sessionGuard &&
        typeof data.hooks.sessionGuard === 'object'
          ? data.hooks.sessionGuard
          : null;
      if (hookBlock) {
        const stages =
          hookBlock.stages && typeof hookBlock.stages === 'object' ? hookBlock.stages : {};
        const settings =
          hookBlock.settings && typeof hookBlock.settings === 'object' ? hookBlock.settings : {};
        return {
          ...settings,
          disabled: hookBlock.enabled === false,
          preInvocationEnabled: stages.PreInvocation !== false,
          preToolUseEnabled: stages.PreToolUse !== false,
          forkestratorEnabled,
        };
      }
      if (data.sessionGuard && typeof data.sessionGuard === 'object' && !Array.isArray(data.sessionGuard)) {
        return { ...data.sessionGuard, forkestratorEnabled };
      }
      return { ...data, forkestratorEnabled };
    }
  } catch {}
  return {};
}

function resolveInt(cfgVal, fallback) {
  return typeof cfgVal === 'number' && Number.isSafeInteger(cfgVal) ? cfgVal : fallback;
}

function resolveBool(cfgVal, fallback) {
  return typeof cfgVal === 'boolean' ? cfgVal : fallback;
}

function resolveMode(cfgVal, fallback = 'nudge') {
  const cfgStr = typeof cfgVal === 'string' ? cfgVal.trim().toLowerCase() : '';
  if (cfgStr === 'block' || cfgStr === 'hard-stop' || cfgStr === 'stop') return 'block';
  if (cfgStr === 'nudge' || cfgStr === 'banner' || cfgStr === 'warn') return 'nudge';
  return fallback;
}

function resolveStampMode(cfgVal, fallback = 'range') {
  const cfgStr = typeof cfgVal === 'string' ? cfgVal.trim().toLowerCase() : '';
  if (cfgStr === 'range' || cfgStr === 'last' || cfgStr === 'created' || cfgStr === 'off') {
    return cfgStr;
  }
  return fallback;
}

function isDisabled(cfg = {}) {
  return resolveBool(cfg.disabled, false);
}

function isModelGuardEnabled(cfg = {}) {
  return resolveBool(cfg.modelGuard, true);
}

function isFanoutGuardEnabled(cfg = {}) {
  return resolveBool(cfg.fanoutGuard, true);
}

function isTamperGuardEnabled(cfg = {}) {
  return resolveBool(cfg.tamperGuard, true);
}

function isForkGateGuardEnabled(cfg = {}) {
  return resolveBool(cfg.forkGateGuard, true);
}

function isEmptySessionGuardEnabled(cfg = {}) {
  return resolveBool(cfg.emptySessionGuard, true);
}

function matchesPrefix(userInput, prefixes) {
  const text = String(userInput || '').trim().toLowerCase();
  if (!text) return false;
  for (const prefix of prefixes) {
    if (text === prefix || text.startsWith(`${prefix} `) || text.startsWith(`${prefix}\n`)) {
      return true;
    }
  }
  return false;
}

function formatDuration(seconds) {
  const mins = Math.floor(Math.max(0, seconds) / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${hours}h ${rem}m` : `${hours}h`;
}

function formatTokens(tokens) {
  if (tokens >= 1000) return `~${Math.floor(tokens / 1000)}k`;
  return String(tokens);
}

function isSubagentTranscript(filePath, payload) {
  if (payload.isSubagent || payload.parentConversationId) return true;
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(HEAD_READ_BYTES);
    const bytesRead = fs.readSync(fd, buf, 0, HEAD_READ_BYTES, 0);
    if (bytesRead <= 0) return false;
    const head = buf.subarray(0, bytesRead).toString('utf8');
    const nl = head.indexOf('\n');
    const firstLine = (nl >= 0 ? head.slice(0, nl) : head).trim();
    if (!firstLine) return false;
    const obj = JSON.parse(firstLine);
    if (obj && obj.type === 'SYSTEM_MESSAGE' && obj.source === 'SYSTEM') {
      const content = String(obj.content || '');
      if (SUBAGENT_SENDER_RE.test(content)) return true;
    }
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  return false;
}

function parsePlannerLine(line) {
  if (!line || !line.includes('"PLANNER_RESPONSE"')) return null;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || obj.type !== 'PLANNER_RESPONSE') return null;
  const ts = obj.created_at;
  if (!ts || typeof ts !== 'string') return null;
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return null;
  const inp = Math.trunc(Number(obj.input_tokens) || 0);
  const cr = Math.trunc(Number(obj.cache_read_tokens) || 0);
  const stepRaw = obj.step_index;
  const stepIndex =
    stepRaw !== undefined && stepRaw !== null && Number.isFinite(Number(stepRaw))
      ? Math.trunc(Number(stepRaw))
      : -1;
  return {
    step_index: stepIndex,
    created_at_epoch: ms / 1000,
    context_tokens: inp + cr,
    model: String(obj.model || ''),
  };
}

function readLastPlannerStep(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return null;

    let prevLen = 0;
    for (const win of TAIL_READ_WINDOWS) {
      const readLen = Math.min(stat.size, win);
      if (readLen <= prevLen) break;
      prevLen = readLen;

      const startPos = stat.size - readLen;
      const buf = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, startPos);
      let chunk = buf.subarray(0, bytesRead).toString('utf8');
      if (startPos > 0) {
        const firstNl = chunk.indexOf('\n');
        chunk = firstNl >= 0 ? chunk.slice(firstNl + 1) : '';
      }

      const lines = chunk.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const parsed = parsePlannerLine(lines[i]);
        if (parsed) return parsed;
      }

      if (readLen >= stat.size) break;
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  return null;
}

function isOrchestratorUserLine(line) {
  if (!line || !line.includes('"USER_INPUT"') || !/gemini-orchestrator/i.test(line)) {
    return false;
  }
  try {
    const obj = JSON.parse(line);
    return Boolean(obj && obj.type === 'USER_INPUT' && hasOrchestratorInvocation(obj.content));
  } catch {
    return false;
  }
}

function scanTranscriptRangeForOrchestrator(fd, startOffset, endOffset) {
  const span = Math.max(0, endOffset - startOffset);
  if (span === 0) return false;
  const buf = Buffer.allocUnsafe(Math.min(TRANSCRIPT_SCAN_CHUNK_BYTES, span));
  const decoder = new StringDecoder('utf8');
  let pos = startOffset;
  let carry = '';
  let skipFirstPartial = startOffset > 0;

  while (pos < endOffset) {
    const toRead = Math.min(buf.length, endOffset - pos);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, pos);
    if (bytesRead <= 0) break;
    pos += bytesRead;

    let text = carry + decoder.write(buf.subarray(0, bytesRead));
    if (pos >= endOffset) {
      text += decoder.end();
    }
    if (skipFirstPartial) {
      const firstNl = text.indexOf('\n');
      if (firstNl < 0) {
        carry = '';
        continue;
      }
      text = text.slice(firstNl + 1);
      skipFirstPartial = false;
    }

    let start = 0;
    let nl = text.indexOf('\n', start);
    while (nl >= 0) {
      const line = text.slice(start, nl).trim();
      if (isOrchestratorUserLine(line)) return true;
      start = nl + 1;
      nl = text.indexOf('\n', start);
    }
    carry = text.slice(start);
  }

  if (!skipFirstPartial && carry.trim() && isOrchestratorUserLine(carry.trim())) {
    return true;
  }
  return false;
}

function transcriptHasOrchestrator(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return false;

    if (stat.size <= TRANSCRIPT_SCAN_MAX_BYTES) {
      return scanTranscriptRangeForOrchestrator(fd, 0, stat.size);
    }
    const half = Math.floor(TRANSCRIPT_SCAN_MAX_BYTES / 2);
    return (
      scanTranscriptRangeForOrchestrator(fd, 0, half) ||
      scanTranscriptRangeForOrchestrator(fd, stat.size - half, stat.size)
    );
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function loadState(statePath) {
  try {
    const data = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      return data;
    }
  } catch {}
  return {};
}

function saveState(statePath, state) {
  try {
    let toWrite = state;
    const entries = Object.entries(state);
    if (entries.length > MAX_STATE_ENTRIES) {
      entries.sort((a, b) => {
        const aTs = a[1] && typeof a[1] === 'object' ? Number(a[1].updated_at) || 0 : 0;
        const bTs = b[1] && typeof b[1] === 'object' ? Number(b[1].updated_at) || 0 : 0;
        return bTs - aTs;
      });
      toWrite = Object.fromEntries(entries.slice(0, MAX_STATE_ENTRIES));
    }
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmpPath = `${statePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(toWrite, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, statePath);
  } catch {}
}

function shortConvId(convId) {
  return String(convId || '').trim().slice(0, 8) || 'session';
}

function parseForkCommand(userInput) {
  const raw = String(userInput || '').trim();
  const lower = raw.toLowerCase();
  for (const prefix of FORK_PREFIXES) {
    if (lower === prefix) {
      return { matched: true, targetId: '', extraNote: '' };
    }
    if (lower.startsWith(`${prefix} `) || lower.startsWith(`${prefix}\n`)) {
      const rest = raw.slice(prefix.length).trim();
      const match = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
      if (!match) return { matched: true, targetId: '', extraNote: '' };
      return {
        matched: true,
        targetId: match[1].trim(),
        extraNote: (match[2] || '').trim(),
      };
    }
  }
  return { matched: false, targetId: '', extraNote: '' };
}

function extractAttachments(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const rawLists = [
    payload.attachments,
    payload.files,
    payload.media,
    payload.images,
    payload.userAttachments,
  ];
  const out = [];
  for (const list of rawLists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string' && item.trim()) {
        out.push(item.trim());
      } else if (item && typeof item === 'object') {
        const loc = item.path || item.filePath || item.uri || item.url || '';
        const name = item.name || item.filename || item.fileName || '';
        const mime = item.mimeType || item.mime_type || item.contentType || item.type || '';
        const label = loc || name || mime || 'attachment';
        const suffix = mime && label !== mime ? ` (${mime})` : '';
        out.push(`${String(label).trim()}${suffix}`);
      }
    }
  }
  return [...new Set(out)].slice(0, MAX_BLOCKED_PROMPTS * 2);
}

function recordBlockedPrompt(entry, userInput, stepIdx, reason, transcriptPath = '', attachments = []) {
  const trimmed = String(userInput || '').trim();
  if (entry.blocked_step !== stepIdx) {
    entry.blocked_step = stepIdx;
    entry.pending_blocked_prompts = [];
    entry.pending_blocked_attachments = [];
  }
  if (!Array.isArray(entry.pending_blocked_prompts)) {
    entry.pending_blocked_prompts = [];
  }
  if (!Array.isArray(entry.pending_blocked_attachments)) {
    entry.pending_blocked_attachments = [];
  }
  if (trimmed && !entry.pending_blocked_prompts.includes(trimmed)) {
    entry.pending_blocked_prompts.push(trimmed);
    if (entry.pending_blocked_prompts.length > MAX_BLOCKED_PROMPTS) {
      entry.pending_blocked_prompts = entry.pending_blocked_prompts.slice(-MAX_BLOCKED_PROMPTS);
    }
  }
  if (Array.isArray(attachments) && attachments.length > 0) {
    for (const att of attachments) {
      const clean = String(att || '').trim();
      if (clean && !entry.pending_blocked_attachments.includes(clean)) {
        entry.pending_blocked_attachments.push(clean);
      }
    }
    if (entry.pending_blocked_attachments.length > MAX_BLOCKED_PROMPTS * 2) {
      entry.pending_blocked_attachments = entry.pending_blocked_attachments.slice(-MAX_BLOCKED_PROMPTS * 2);
    }
  }
  if (reason) {
    entry.blocked_reason = reason;
  }
  if (transcriptPath) {
    entry.transcript_path = transcriptPath;
  }
}

function clearBlockedPrompts(entry) {
  delete entry.pending_blocked_prompts;
  delete entry.pending_blocked_attachments;
  delete entry.blocked_reason;
  delete entry.blocked_step;
}

function resolveForkTarget(state, targetId) {
  const needle = String(targetId || '').trim().toLowerCase();
  if (!needle) return null;
  if (state[targetId] && typeof state[targetId] === 'object') {
    return { conversationId: targetId, entry: state[targetId] };
  }
  let best = null;
  for (const [id, entry] of Object.entries(state)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (id.toLowerCase().startsWith(needle)) {
      const ts = Number(entry.updated_at) || 0;
      if (!best || ts > best.ts) {
        best = { conversationId: id, entry, ts };
      }
    }
  }
  return best ? { conversationId: best.conversationId, entry: best.entry } : null;
}

function buildForkResumeSystemMessage({
  sourceId,
  entry,
  extraNote,
  orchestratorActive = false,
  forkStampSourceDate = 'range',
  forkArchiveSource = false,
  platform = process.platform,
}) {
  const shortId = shortConvId(sourceId);
  const blockedPrompts = Array.isArray(entry.pending_blocked_prompts) ? entry.pending_blocked_prompts : [];
  const blockedAttachments = Array.isArray(entry.pending_blocked_attachments)
    ? entry.pending_blocked_attachments
    : [];
  const lines = [
    `This fresh thread was forked from previous conversation [${shortId}](conversation://${sourceId}) via \`!fork\`.`,
  ];
  if (orchestratorActive) {
    lines.push(
      '- **Orchestration mode:** `gemini-orchestrator` was active in the parent thread — continue operating under `gemini-orchestrator`.'
    );
  }
  if (entry.blocked_reason) {
    lines.push(`- **Reason:** ${entry.blocked_reason}`);
  }
  if (entry.transcript_path) {
    lines.push(
      `- **Previous transcript:** \`${entry.transcript_path}\` *(inspect only the tail if needed — including any image/file attachments from the blocked turn — do not re-read the full log)*`
    );
  }
  if (blockedPrompts.length > 0) {
    lines.push(
      '',
      '### Resume Task (Previously Blocked Message' + (blockedPrompts.length > 1 ? 's' : '') + ')'
    );
    for (const msg of blockedPrompts) {
      lines.push(`> ${String(msg).replace(/\r?\n/g, '\n> ')}`);
    }
  }
  if (blockedAttachments.length > 0) {
    lines.push('', '### Blocked Attachments');
    for (const att of blockedAttachments) {
      lines.push(`- ${att}`);
    }
  }
  if (extraNote) {
    lines.push('', '### Additional User Instructions', extraNote);
  }
  if (forkStampSourceDate && forkStampSourceDate !== 'off') {
    const cliBin =
      platform === 'win32'
        ? '%USERPROFILE%\\.contextuate\\bin\\ctxu8.cmd'
        : '~/.contextuate/bin/ctxu8';
    const archiveFlag = forkArchiveSource ? ' --archive' : '';
    lines.push(
      '',
      '### Turn-1 Rollover Title Housekeeping (Run Immediately)',
      `As your **very first tool call** (even in Plan Mode), run \`${cliBin} agy conversation stamp ${sourceId} --mode ${forkStampSourceDate} --to-current${archiveFlag}\` to date-stamp the retired source thread and carry its clean base title onto this thread.`
    );
  }
  lines.push(
    '',
    `Begin your reply with \`Forked from [${shortId}](conversation://${sourceId})\` and immediately handle the resumed task above.`
  );
  return lines.join('\n');
}

function makeTerminate(message) {
  return {
    injectSteps: [{ errorMessage: { userMessage: message } }],
    terminationBehavior: 'terminate',
  };
}

function makeBanner(markdown) {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: '',
          metadata: { user_markdown: markdown },
        },
      },
    ],
  };
}

function isProtectedGuardTarget(name, args) {
  const norm = (val) => String(val || '').replace(/\\/g, '/');
  if (name === 'write_file' || name === 'edit_file') {
    return GUARD_PROTECTED_RE.test(norm(args.Path || args.path));
  }
  if (name === 'run_command') {
    const cmdStr = norm(args.CommandLine || args.command);
    return GUARD_PROTECTED_RE.test(cmdStr) || GUARD_PROTECTED_CLI_RE.test(cmdStr);
  }
  return false;
}

function resolveForkestratorBaseDir(options = {}) {
  const explicitDir = (options.forkestratorDir || process.env.CONTEXTUATE_FORKESTRATOR_DIR || '').trim();
  if (explicitDir) return path.resolve(explicitDir);
  const explicitCfg = (options.configPath || process.env.CONTEXTUATE_CONFIG_PATH || '').trim();
  if (explicitCfg) return path.join(path.dirname(path.resolve(explicitCfg)), 'forkestrator');
  return path.join(os.homedir(), '.contextuate', 'forkestrator');
}

function findActiveForkestratorPhase(convId, baseDir, preferredGroups = null, { includePausedOrAborted = false } = {}) {
  const id = String(convId || '').trim();
  if (!id || id === 'ephemeral' || !baseDir || !fs.existsSync(baseDir)) return null;

  let candidateDirs = [];
  if (Array.isArray(preferredGroups)) {
    for (const candidate of preferredGroups) {
      const name = String(candidate || '').trim();
      if (!name || name === '.' || name === '..' || !/^[a-zA-Z0-9._-]+$/.test(name)) continue;
      if (!candidateDirs.includes(name)) candidateDirs.push(name);
    }
  } else {
    try {
      for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
        if (entry.isDirectory()) candidateDirs.push(entry.name);
      }
    } catch {
      return null;
    }
  }

  for (const dirName of candidateDirs) {
    const groupDir = path.join(baseDir, dirName);
    const manifestPath = path.join(groupDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    let raw = '';
    try {
      raw = fs.readFileSync(manifestPath, 'utf8');
    } catch {
      continue;
    }
    if (!raw.includes(id)) continue;
    let manifest = null;
    try {
      manifest = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!manifest || !Array.isArray(manifest.phases)) continue;
    const statusAllowed =
      manifest.status === 'active' ||
      (includePausedOrAborted && (manifest.status === 'paused' || manifest.status === 'aborted'));
    if (!statusAllowed) continue;
    const phase = manifest.phases.find((p) => p && p.sessionId === id);
    if (!phase) continue;
    return { groupId: manifest.groupId, groupDir, manifestPath, manifest, phase };
  }
  return null;
}

function consumeForkestratorSteering(convId, nowTs, options = {}) {
  try {
    if (options.enabled === false) return null;
    const id = String(convId || '').trim();
    if (!id || id === 'ephemeral') return null;
    const baseDir = resolveForkestratorBaseDir(options);
    const found = findActiveForkestratorPhase(id, baseDir);
    if (!found || Number(found.phase.phase) < 1) return null;
    const list = Array.isArray(found.manifest.steering) ? found.manifest.steering : [];
    if (!list.length) return null;

    const phaseKey = String(found.phase.phase);
    const pending = list.filter((entry) => {
      if (!entry || entry.expiredAt) return false;
      const delivered = entry.deliveredTo && typeof entry.deliveredTo === 'object' ? entry.deliveredTo : {};
      if (delivered[phaseKey]) return false;
      return entry.targetPhase === 'all' || Number(entry.targetPhase) === Number(found.phase.phase);
    });
    if (!pending.length) return null;

    const nowIso = new Date(nowTs * 1000).toISOString();
    for (const entry of pending) {
      if (!entry.deliveredTo || typeof entry.deliveredTo !== 'object') entry.deliveredTo = {};
      entry.deliveredTo[phaseKey] = nowIso;
    }
    found.manifest.updatedAt = nowIso;
    const tmpPath = `${found.manifestPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(found.manifest, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, found.manifestPath);

    return {
      groupId: found.groupId,
      phase: Number(found.phase.phase),
      totalPhases: found.manifest.totalPhases,
      notes: pending.map((e) => ({ seq: e.seq, targetPhase: e.targetPhase, note: e.note })),
    };
  } catch {
    return null;
  }
}

function buildSteeringInjectStep(steering) {
  const total = steering.totalPhases ? `/${steering.totalPhases}` : '';
  const body = steering.notes
    .map((n) => `- (#${n.seq}${n.targetPhase === 'all' ? ', all phases' : `, Phase ${n.targetPhase}`}) ${n.note}`)
    .join('\n');
  const msg =
    `[Forkestrator Steering Directive — group=${steering.groupId} phase=${steering.phase}${total}]\n\n` +
    `New steering directive(s) from the Origin control center targeting this phase:\n${body}\n\n` +
    `Apply these directives immediately to your current work before proceeding or spawning the next phase.`;
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: msg,
        },
      },
    ],
  };
}

function detectEmptyConversationCommand(cmdStr) {
  const raw = String(cmdStr || '').trim();
  if (!raw) return null;

  if (AGY_CONV_CREATE_RE.test(raw)) {
    if (/(?:^|\s)(?:-h|--help|--allow-empty)(?=\s|$)/.test(raw)) {
      return null;
    }
    const hasPromptFile = /(?:^|\s)--prompt-file(?:=|\s+)\S/.test(raw);
    const promptMatch = raw.match(/(?:^|\s)--prompt(?:=|\s+)(?:"([^"]*)"|'([^']*)'|((?!-)\S+))/);
    const promptValue = promptMatch ? (promptMatch[1] ?? promptMatch[2] ?? promptMatch[3] ?? '').trim() : '';
    if (!hasPromptFile && !promptValue) {
      return (
        'Empty session guard: do not start a blank Antigravity conversation without an initial prompt. ' +
        'Pass --prompt "<instructions>" or --prompt-file <path> (or --allow-empty if an intentionally blank thread is required).'
      );
    }
    return null;
  }

  if (RAW_CREATE_CONV_URL_RE.test(raw)) {
    if (/(?:^|\s)--allow-empty(?=\s|$)/.test(raw)) return null;
    const bodyMatch = raw.match(/(?:^|\s)(?:-d|--data|--data-raw|--data-binary)(?:=|\s+)(?:'(\{[\s\S]*?\})'|"(\{[\s\S]*?\})")/);
    const jsonBody = bodyMatch ? (bodyMatch[1] ?? bodyMatch[2] ?? '') : '';
    if (jsonBody && !/"prompt"\s*:/.test(jsonBody)) {
      return (
        'Empty session guard: CreateConversation request omits "prompt", which spawns a blank idle conversation. ' +
        'Include a non-empty "prompt": [{"text": "..."}] payload (or use ctxu8 agy conversation create --prompt "...").'
      );
    }
  }

  return null;
}

function evaluatePreToolUse(payload, cfg = {}, options = {}) {
  if (isDisabled(cfg)) return { decision: 'allow' };
  const toolCall = payload.toolCall;
  if (!toolCall || typeof toolCall !== 'object') return { decision: 'allow' };

  const name = String(toolCall.name || '');
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};

  // Tamper guard: subagents and swarm workers may never modify installed guard hooks/config/state.
  // Fast-path: only check subagent status when the tool call actually touches a protected guard path.
  if (isTamperGuardEnabled(cfg) && isProtectedGuardTarget(name, args)) {
    const transcriptRaw = String(payload.transcriptPath || '').trim();
    const isSub =
      Boolean(payload.isSubagent || payload.parentConversationId) ||
      (transcriptRaw && fs.existsSync(transcriptRaw) && isSubagentTranscript(transcriptRaw, payload));
    if (isSub) {
      return {
        decision: 'deny',
        reason:
          'Tamper guard: subagents and swarm workers may not modify installed session-guard hooks, ' +
          'hooks.json, or guard state/config. Adjust your model/tool arguments instead.',
      };
    }
    return { decision: 'allow' };
  }

  // Forkestrator Brief & Wait gate: while a gated phase is awaiting human approval on Turn 1,
  // allow read-only inspection (read_file) and block mutating/execution tools until the user replies.
  if (
    cfg.forkestratorEnabled !== false &&
    isForkGateGuardEnabled(cfg) &&
    FORK_GATE_BLOCKED_TOOLS.has(name) &&
    payload.conversationId
  ) {
    const convId = String(payload.conversationId).trim();
    const baseDir = resolveForkestratorBaseDir({
      configPath: options.configPath || (process.env.CONTEXTUATE_CONFIG_PATH || '').trim() || undefined,
      forkestratorDir: options.forkestratorDir,
    });
    const found = findActiveForkestratorPhase(convId, baseDir, null, { includePausedOrAborted: true });
    if (found && Number(found.phase.phase) >= 1) {
      if (found.manifest.status === 'aborted') {
        const reasonText = found.manifest.abortReason ? ` (${found.manifest.abortReason})` : '';
        return {
          decision: 'deny',
          reason:
            `Forkestrator control halt (Phase ${found.phase.phase} of "${found.groupId}"): ` +
            `This forkestration group was aborted from Origin${reasonText}. ` +
            `Stop mutating work and summarize your current state to the user.`,
        };
      }
      if (found.manifest.status === 'paused' && found.manifest.pauseHard) {
        const reasonText = found.manifest.pauseReason ? ` (${found.manifest.pauseReason})` : '';
        return {
          decision: 'deny',
          reason:
            `Forkestrator hard pause (Phase ${found.phase.phase} of "${found.groupId}"): ` +
            `This forkestration group was hard-paused from Origin${reasonText}. ` +
            `Stop mutating work until Origin runs "ctxu8 agy fork resume ${found.groupId}".`,
        };
      }
    }
    if (found && found.manifest.status === 'active' && found.phase.status === 'gated') {
      const total = found.manifest.totalPhases ? `/${found.manifest.totalPhases}` : '';
      return {
        decision: 'deny',
        reason:
          `Forkestrator Brief & Wait gate (Phase ${found.phase.phase}${total} of "${found.groupId}"): ` +
          `This phase is waiting for human approval before executing. ` +
          `Use read_file to read handoff.md/spec.md, present a concise Gate Brief in chat, ` +
          `and wait for the user's reply before running commands, editing files, or spawning workers.`,
      };
    }
    if (!found) {
      const statePath = options.statePath || defaultStatePath();
      const state = loadState(statePath);
      const gatedGroup = state[convId]?.forkestrator_gated_group;
      if (gatedGroup) {
        return {
          decision: 'deny',
          reason:
            `Forkestrator Brief & Wait gate ("${gatedGroup}"): ` +
            `This phase is waiting for human approval before executing. ` +
            `Present your read-only Gate Brief in chat and wait for the user's reply before running commands, editing files, or spawning workers.`,
        };
      }
    }
  }

  // Empty-session guard: never spawn a blank Antigravity conversation without an initial prompt.
  if (isEmptySessionGuardEnabled(cfg) && name === 'run_command') {
    const emptyReason = detectEmptyConversationCommand(args.CommandLine || args.command || '');
    if (emptyReason) {
      return { decision: 'deny', reason: emptyReason };
    }
  }

  if (!isFanoutGuardEnabled(cfg)) return { decision: 'allow' };
  const parentModel = String(payload.modelName || '').trim();
  const parentIsCarbon = CARBON_MODEL_RE.test(parentModel);

  if (name === 'invoke_subagent') {
    const reqModel = String(args.Model || 'inherit').trim().toLowerCase();
    if (parentIsCarbon && (reqModel === '' || reqModel === 'inherit' || reqModel === 'pro')) {
      return {
        decision: 'deny',
        reason:
          `Quota guard: parent session is on ${parentModel}. ` +
          `Do not spawn invoke_subagent with Model="${reqModel || 'inherit'}" (silently inherits Carbon). ` +
          `Re-invoke with Model="flash" (or "flash_lite" for trivial lookups), OR use ` +
          `swarm(action="add", model="gemini-helium-high") / swarm(action="add", model="gemini-4-neon-medium") ` +
          `when you need a specific Gemini model pinned.`,
      };
    }
    return { decision: 'allow' };
  }

  if (name === 'swarm' && String(args.action || '').toLowerCase() === 'add') {
    const rawModel = String(args.model || '').trim();
    const isInherit = !rawModel || rawModel.toLowerCase() === 'inherit';
    const effectiveModel = isInherit ? parentModel : rawModel;
    const effectiveIsCarbon = CARBON_MODEL_RE.test(effectiveModel);

    if (effectiveIsCarbon) {
      const detail = isInherit
        ? `parent session is on ${parentModel} and swarm(action="add") omitted \`model\` (or used "inherit"), which would silently inherit Carbon.`
        : `swarm(action="add") requested Carbon (${effectiveModel}), which is blocked for swarm workers to prevent quota burn.`;
      return {
        decision: 'deny',
        reason:
          `Quota guard: ${detail} ` +
          `Explicitly pin model="gemini-helium-high" (fastest/cheapest for code & tests) or "gemini-4-neon-medium" for swarm workers.`,
      };
    }
    return { decision: 'allow' };
  }

  return { decision: 'allow' };
}

export function syncForkestratorPhaseRunning(convId, userInput, nowTs, options = {}) {
  try {
    if (options.enabled === false) return null;
    const id = String(convId || '').trim();
    if (!id || id === 'ephemeral') return null;
    const baseDir = resolveForkestratorBaseDir(options);
    if (!fs.existsSync(baseDir)) return null;

    const headerMatch = String(userInput || '').match(FORKESTRATOR_HEADER_RE);
    let preferredGroups = null;
    let headerGate = '';
    if (headerMatch) {
      const candidate = headerMatch[1];
      if (candidate === '.' || candidate === '..') return null;
      preferredGroups = [candidate];
      headerGate = (headerMatch[2]?.match(FORKESTRATOR_GATE_RE)?.[1] || '').toLowerCase();
    }

    const found = findActiveForkestratorPhase(id, baseDir, preferredGroups);
    if (!found) return null;
    const { groupDir, manifestPath, manifest, phase } = found;

    if (phase.status !== 'spawned' && phase.status !== 'gated') {
      return { groupId: manifest.groupId, phase: phase.phase, status: phase.status, updated: false };
    }

    const hasPlannerResponse =
      typeof options.hasPlannerResponse === 'boolean'
        ? options.hasPlannerResponse
        : Boolean(options.hasTranscriptFile);
    const isGateBriefTurn = Boolean(headerMatch && headerGate === 'gated' && !hasPlannerResponse);
    const iso = new Date((Number.isFinite(nowTs) ? nowTs : Date.now() / 1000) * 1000).toISOString();
    const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_');
    const pad = String(Math.max(0, Math.trunc(Number(phase.phase) || 0))).padStart(2, '0');
    const ledgerPath = path.join(groupDir, 'sessions', `${pad}-${safeId}.json`);

    const persist = () => {
      manifest.updatedAt = iso;
      const tmpManifest = `${manifestPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpManifest, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      fs.renameSync(tmpManifest, manifestPath);

      fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      const tmpLedger = `${ledgerPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpLedger, JSON.stringify(phase, null, 2) + '\n', 'utf8');
      fs.renameSync(tmpLedger, ledgerPath);
    };

    // Brief & Wait Turn 1: keep phase status = 'gated' until the human replies on Turn 2+.
    if (phase.status === 'gated' && isGateBriefTurn) {
      phase.briefedAt = phase.briefedAt || iso;
      persist();
      return {
        groupId: manifest.groupId,
        phase: phase.phase,
        status: 'gated',
        updated: true,
        briefing: true,
      };
    }

    // Legacy idle gated recovery: if an older version parked <NN>-pending-prompt.md on disk
    // and Turn 1 arrived without the Forkestrator header, recover & deliver it automatically.
    let injectedPrompt = '';
    if (phase.status === 'gated' && !hasPlannerResponse && !headerMatch) {
      const pendingPath = path.join(groupDir, 'sessions', `${pad}-pending-prompt.md`);
      if (fs.existsSync(pendingPath)) {
        try {
          injectedPrompt = fs.readFileSync(pendingPath, 'utf8').trim();
          fs.renameSync(pendingPath, path.join(groupDir, 'sessions', `${pad}-pending-prompt.delivered.md`));
        } catch {}
      }
    }

    const wasGated = phase.status === 'gated';
    phase.status = 'running';
    phase.startedAt = phase.startedAt || iso;
    if (wasGated) {
      phase.approvedAt = phase.approvedAt || iso;
    }
    persist();
    return {
      groupId: manifest.groupId,
      phase: phase.phase,
      status: 'running',
      updated: true,
      ...(wasGated ? { approved: true } : {}),
      ...(injectedPrompt ? { injectedPrompt } : {}),
    };
  } catch {}
  return null;
}

export function evaluate(payload, options = {}) {
  if (!payload || typeof payload !== 'object') return {};
  const cfg = loadConfig(options.configPath || defaultConfigPath());
  if (payload.hookEventName === 'PreToolUse' || payload.toolCall) {
    if (cfg.preToolUseEnabled === false) return { decision: 'allow' };
    return evaluatePreToolUse(payload, cfg, options);
  }
  if (isDisabled(cfg) || cfg.preInvocationEnabled === false) return {};

  const userInput = payload.lastUserInput || '';
  const attachments = extractAttachments(payload);
  const forkCmd = parseForkCommand(userInput);

  // Only gate at the start of a user turn, never mid-tool-loop — except `!fork <id>`
  // which may arrive queued while Turn 1 is still in flight (guarded against re-injection below).
  const invNum = payload.invocationNum;
  let isMidTurnLoop = false;
  if (invNum !== undefined && invNum !== null) {
    const parsedInv = Number(invNum);
    if (Number.isFinite(parsedInv) && Math.trunc(parsedInv) > 1) {
      isMidTurnLoop = true;
    }
  }
  if (isMidTurnLoop && !forkCmd.matched) {
    if (payload.conversationId && cfg.forkestratorEnabled !== false) {
      const midNowTs = options.now === undefined || options.now === null ? Date.now() / 1000 : Number(options.now);
      const steering = consumeForkestratorSteering(payload.conversationId, midNowTs, {
        configPath: options.configPath || (process.env.CONTEXTUATE_CONFIG_PATH || '').trim() || undefined,
        forkestratorDir: options.forkestratorDir,
        enabled: cfg.forkestratorEnabled !== false,
      });
      if (steering) return buildSteeringInjectStep(steering);
    }
    return {};
  }

  if (matchesPrefix(userInput, SILENT_BYPASS_PREFIXES)) {
    return {};
  }
  const isForce = matchesPrefix(userInput, FORCE_OVERRIDE_PREFIXES);
  const hasOrchestrator = hasOrchestratorInvocation(userInput);
  const fanoutCmd = detectFanoutCommand(userInput);

  const transcriptRaw = String(payload.transcriptPath || '').trim();
  let hasTranscriptFile = false;
  if (transcriptRaw) {
    try {
      hasTranscriptFile = fs.statSync(transcriptRaw).isFile();
    } catch {
      hasTranscriptFile = false;
    }
  }

  if (hasTranscriptFile && isSubagentTranscript(transcriptRaw, payload)) {
    return {};
  }
  if (!hasTranscriptFile && (payload.isSubagent || payload.parentConversationId)) {
    return {};
  }

  const last = hasTranscriptFile ? readLastPlannerStep(transcriptRaw) : null;
  const activeModel = String(payload.modelName || (last && last.model) || '').trim();
  const nowTs = options.now === undefined || options.now === null ? Date.now() / 1000 : Number(options.now);
  const statePath = options.statePath || defaultStatePath();
  const convId = String(payload.conversationId || transcriptRaw || 'ephemeral');
  const stepIdx = last ? last.step_index : -1;

  let forkSyncRes = null;
  if (payload.conversationId && cfg.forkestratorEnabled !== false) {
    const headerMatch = String(userInput || '').match(FORKESTRATOR_HEADER_RE);
    const headerGate = headerMatch ? (headerMatch[2]?.match(FORKESTRATOR_GATE_RE)?.[1] || '').toLowerCase() : '';
    const isGateBriefTurn = Boolean(headerMatch && headerGate === 'gated' && !last);

    forkSyncRes = syncForkestratorPhaseRunning(payload.conversationId, userInput, nowTs, {
      configPath: options.configPath || (process.env.CONTEXTUATE_CONFIG_PATH || '').trim() || undefined,
      forkestratorDir: options.forkestratorDir,
      hasPlannerResponse: Boolean(last),
      enabled: cfg.forkestratorEnabled !== false,
    });

    // Track Brief & Wait gate in session-guard state to eliminate any sub-ms manifest write race
    // on Turn 1, and clear it automatically once the user replies on Turn 2+.
    if (forkSyncRes?.briefing || (isGateBriefTurn && headerMatch[1] !== '.' && headerMatch[1] !== '..')) {
      const state = loadState(statePath);
      const existing = state[convId];
      const entry = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {};
      entry.forkestrator_gated_group = forkSyncRes?.groupId || headerMatch[1];
      entry.updated_at = nowTs;
      state[convId] = entry;
      saveState(statePath, state);
    } else if (forkSyncRes?.approved || forkSyncRes?.status === 'running' || Boolean(last)) {
      const state = loadState(statePath);
      if (state[convId]?.forkestrator_gated_group) {
        const entry = { ...state[convId] };
        delete entry.forkestrator_gated_group;
        entry.updated_at = nowTs;
        state[convId] = entry;
        saveState(statePath, state);
      }
    }
  }

  if (forkSyncRes?.injectedPrompt) {
    const recoveredMsg =
      `[Forkestrator Pending Handoff Recovered — group=${forkSyncRes.groupId} phase=${forkSyncRes.phase}]\n\n` +
      `This gated phase conversation was created idle without an initial prompt. ` +
      `The saved Forkestrator handoff is injected below — read handoff.md immediately and address the user's message with full phase context:\n\n` +
      forkSyncRes.injectedPrompt;
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: recoveredMsg,
          },
        },
      ],
    };
  }

  if (payload.conversationId && cfg.forkestratorEnabled !== false && !forkCmd.matched) {
    const steering = consumeForkestratorSteering(payload.conversationId, nowTs, {
      configPath: options.configPath || (process.env.CONTEXTUATE_CONFIG_PATH || '').trim() || undefined,
      forkestratorDir: options.forkestratorDir,
      enabled: cfg.forkestratorEnabled !== false,
    });
    if (steering) return buildSteeringInjectStep(steering);
  }

  // Reverse `!fork <id>`: register source thread (if no ID / same thread) OR inject handoff context into a new thread.
  if (forkCmd.matched) {
    const state = loadState(statePath);
    if (!forkCmd.targetId) {
      const existing = state[convId];
      const entry = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {};
      if (transcriptRaw) entry.transcript_path = transcriptRaw;
      if (
        !entry.orchestrator_active &&
        (hasOrchestrator || (hasTranscriptFile && transcriptHasOrchestrator(transcriptRaw)))
      ) {
        entry.orchestrator_active = true;
      }
      if (!entry.blocked_reason) entry.blocked_reason = 'Manual handoff via !fork';
      entry.updated_at = nowTs;
      state[convId] = entry;
      saveState(statePath, state);
      return makeTerminate(
        `Saved handoff pointer for this thread. Open a fresh thread and paste:\n\n` +
          `!fork ${shortConvId(convId)}`
      );
    }

    const resolved = resolveForkTarget(state, forkCmd.targetId);
    if (!resolved) {
      return makeTerminate(
        `No saved handoff state found for "${forkCmd.targetId}". ` +
          `Run \`!fork\` in the source thread first, then paste the printed \`!fork <id>\` command in a fresh thread.`
      );
    }
    if (resolved.conversationId === convId) {
      return makeTerminate(
        `This is already conversation ${shortConvId(convId)}. Open a fresh thread and paste:\n\n` +
          `!fork ${shortConvId(convId)}`
      );
    }

    const currentEntry =
      state[convId] && typeof state[convId] === 'object' && !Array.isArray(state[convId])
        ? { ...state[convId] }
        : {};
    if (isMidTurnLoop && currentEntry.forked_from === resolved.conversationId) {
      return {};
    }
    const sourceOrchestrator =
      Boolean(resolved.entry.orchestrator_active) ||
      Boolean(
        resolved.entry.transcript_path &&
          fs.existsSync(resolved.entry.transcript_path) &&
          transcriptHasOrchestrator(resolved.entry.transcript_path)
      );
    if (sourceOrchestrator || hasOrchestrator) {
      currentEntry.orchestrator_active = true;
    }
    currentEntry.forked_from = resolved.conversationId;
    currentEntry.updated_at = nowTs;
    state[convId] = currentEntry;
    saveState(statePath, state);

    const sysMsg = buildForkResumeSystemMessage({
      sourceId: resolved.conversationId,
      entry: resolved.entry,
      extraNote: forkCmd.extraNote,
      orchestratorActive: sourceOrchestrator,
      forkStampSourceDate: resolveStampMode(cfg.forkStampSourceDate, 'range'),
      forkArchiveSource: resolveBool(cfg.forkArchiveSource, false),
      platform: options.platform || process.platform,
    });
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: sysMsg,
          },
        },
      ],
    };
  }

  // Persist thread-level `gemini-orchestrator` activation so subsequent discussion turns
  // (or model switches to Carbon / bounded fan-outs within the same orchestrator thread)
  // never re-trigger the missing-orchestrator guard.
  if (hasOrchestrator) {
    const state = loadState(statePath);
    const existing = state[convId];
    const entry = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {};
    if (
      !entry.orchestrator_active ||
      entry.pending_model_guard ||
      entry.pending_fanout_guard ||
      (transcriptRaw && entry.transcript_path !== transcriptRaw)
    ) {
      entry.orchestrator_active = true;
      delete entry.orchestrator_checked_step;
      delete entry.pending_model_guard;
      delete entry.pending_fanout_guard;
      clearBlockedPrompts(entry);
      if (transcriptRaw) entry.transcript_path = transcriptRaw;
      entry.updated_at = nowTs;
      state[convId] = entry;
      saveState(statePath, state);
    }
  }

  // Pre-turn model & multi-agent fan-out guards (fire even on Turn 1 before any tokens are billed).
  const candidateModelGuard = isModelGuardEnabled(cfg) && isCarbonHighModel(activeModel);
  const candidateFanoutGuard = isFanoutGuardEnabled(cfg) && Boolean(fanoutCmd);

  if (!hasOrchestrator && (candidateModelGuard || candidateFanoutGuard)) {
    const state = loadState(statePath);
    const existing = state[convId];
    const entry = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {};

    const fanoutKey = fanoutCmd ? `${stepIdx}:${fanoutCmd}` : '';
    const alreadyAcked =
      (!candidateModelGuard || entry.acked_model_guard === activeModel) &&
      (!candidateFanoutGuard || entry.acked_fanout_guard === fanoutKey);

    let orchestratorActive = Boolean(entry.orchestrator_active);
    if (
      !orchestratorActive &&
      !isForce &&
      !alreadyAcked &&
      hasTranscriptFile &&
      (stepIdx < 0 || entry.orchestrator_checked_step !== stepIdx)
    ) {
      if (transcriptHasOrchestrator(transcriptRaw)) {
        orchestratorActive = true;
        entry.orchestrator_active = true;
        delete entry.orchestrator_checked_step;
        delete entry.pending_model_guard;
        delete entry.pending_fanout_guard;
        clearBlockedPrompts(entry);
        if (transcriptRaw) entry.transcript_path = transcriptRaw;
        entry.updated_at = nowTs;
        state[convId] = entry;
        saveState(statePath, state);
      } else if (stepIdx >= 0) {
        entry.orchestrator_checked_step = stepIdx;
      }
    }

    const needsModelGuard = candidateModelGuard && !orchestratorActive;
    const needsFanoutGuard = candidateFanoutGuard && !orchestratorActive;

    if (!needsModelGuard && !needsFanoutGuard) {
      if (!last) return {};
    } else if (isForce) {
      clearBlockedPrompts(entry);
      if (needsModelGuard) {
        delete entry.pending_model_guard;
        entry.acked_model_guard = activeModel;
      }
      if (needsFanoutGuard) {
        delete entry.pending_fanout_guard;
        entry.acked_fanout_guard = `${stepIdx}:${fanoutCmd}`;
      }
      entry.updated_at = nowTs;
      state[convId] = entry;
      saveState(statePath, state);
      // Fall through if transcript exists so context/stale guards can also record !force.
      if (!last) return {};
    } else {
      // Guard A: Multi-agent fan-out (/teamwork or /swarm) without /gemini-orchestrator
      if (needsFanoutGuard) {
        const fanoutKey = `${stepIdx}:${fanoutCmd}`;
        if (entry.pending_fanout_guard === fanoutKey) {
          delete entry.pending_fanout_guard;
          entry.acked_fanout_guard = fanoutKey;
          entry.updated_at = nowTs;
          state[convId] = entry;
          saveState(statePath, state);
        } else if (entry.acked_fanout_guard !== fanoutKey) {
          entry.pending_fanout_guard = fanoutKey;
          recordBlockedPrompt(
            entry,
            userInput,
            stepIdx,
            `Multi-agent fan-out guard (/${fanoutCmd})`,
            transcriptRaw,
            attachments
          );
          entry.updated_at = nowTs;
          state[convId] = entry;
          saveState(statePath, state);
          const modelNote = activeModel
            ? ` Current model: ${activeModel}${isHighBurnModel(activeModel) ? ' (high-burn tier!)' : ''}.`
            : '';
          return makeTerminate(
            `Multi-agent quota guard (/${fanoutCmd}):${modelNote}\n\n` +
              `Why this is blocked: /${fanoutCmd} spawns multiple parallel agents that inherit the parent model ` +
              `and thinking level by default and can run uncapped multi-wave loops (100+ turns per worker). ` +
              `Running /${fanoutCmd} on Carbon High or Neon High — or without explicit worker model pinning — ` +
              `can burn a weekly quota in a single session.\n\n` +
              `Recommended instead:\n` +
              `- Start on Gemini 4 Neon (Low or Medium) and invoke /gemini-orchestrator (caps at <= 3 concurrent workers, pins execution workers to Helium/Neon, and uses artifact-first handoffs).\n` +
              `- Or explicitly pin worker models (e.g. gemini-helium-high) and wave caps in your prompt.\n\n` +
              `Resend (or prefix !force) to proceed anyway, or open a fresh thread and paste:\n\n` +
              `!fork ${shortConvId(convId)}`
          );
        }
      }

      // Guard B: Carbon High / XHigh on main thread without /gemini-orchestrator
      if (needsModelGuard) {
        if (entry.pending_model_guard === activeModel) {
          delete entry.pending_model_guard;
          entry.acked_model_guard = activeModel;
          clearBlockedPrompts(entry);
          entry.updated_at = nowTs;
          state[convId] = entry;
          saveState(statePath, state);
        } else if (entry.acked_model_guard !== activeModel) {
          entry.pending_model_guard = activeModel;
          recordBlockedPrompt(
            entry,
            userInput,
            stepIdx,
            `High-burn model guard (${activeModel})`,
            transcriptRaw,
            attachments
          );
          entry.updated_at = nowTs;
          state[convId] = entry;
          saveState(statePath, state);
          return makeTerminate(
            `High-burn model guard (${activeModel} without /gemini-orchestrator):\n\n` +
              `Why this is blocked: Running the main thread on Carbon (High) bills thinking/output tokens at 5x input ` +
              `($20/1M output) AND every invoke_subagent, /swarm, or /teamwork worker defaults to Model: inherit — ` +
              `silently multiplying Carbon (High) across every spawned agent and burning weekly quota at breakneck speed.\n\n` +
              `Recommended instead:\n` +
              `- Switch the main thread to Gemini 4 Neon (Low) or Neon (Medium) and use /gemini-orchestrator.\n` +
              `- Let the orchestrator delegate a single bounded Carbon (High) planning/audit pass that writes an artifact, then execute on Helium / Neon.\n\n` +
              `Resend (or prefix !force) to proceed anyway, or open a fresh thread and paste:\n\n` +
              `!fork ${shortConvId(convId)}`
          );
        }
      }
    }
  }

  if (!last) return {};

  const idleSec = Math.max(0, nowTs - last.created_at_epoch);
  const idleMin = idleSec / 60;
  const ctx = last.context_tokens;

  const staleCacheMode = resolveMode(cfg.staleCacheMode, 'nudge');
  const contextCeilingMode = resolveMode(cfg.contextCeilingMode, 'nudge');
  const staleMin1 = resolveInt(cfg.staleCacheLargeThreadIdleMinutes ?? cfg.staleMin1, 60);
  const staleTok1 = resolveInt(cfg.staleCacheLargeThreadMinTokens ?? cfg.staleTokens1, 150_000);
  const staleMin2 = resolveInt(cfg.staleCacheMediumThreadIdleMinutes ?? cfg.staleMin2, 120);
  const staleTok2 = resolveInt(cfg.staleCacheMediumThreadMinTokens ?? cfg.staleTokens2, 80_000);
  const nudgeTok = resolveInt(cfg.contextNudgeTokens ?? cfg.nudgeTokens, 180_000);
  const ceilingTok = resolveInt(cfg.contextCeilingTokens ?? cfg.ceilingTokens, 250_000);
  const ceilingStep = Math.max(
    10_000,
    resolveInt(cfg.contextCeilingStepTokens ?? cfg.ceilingStep, 100_000)
  );

  const state = loadState(statePath);
  const existing = state[convId];
  const entry = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {};
  let dirty = false;

  // If the user ran /compact and context shrank, reset nudge/ceiling bands cleanly.
  if (entry.nudged_band && ctx < nudgeTok) {
    delete entry.nudged_band;
    dirty = true;
  }
  if (entry.acked_ceiling_band && ctx < ceilingTok) {
    delete entry.acked_ceiling_band;
    delete entry.pending_ceiling_band;
    delete entry.pending_ceiling_step;
    dirty = true;
  }

  // Explicit `!force` / `--force` / `/continue`: allow immediately AND record
  // the override for both stale-cache (this step) and context ceiling (+ceilingStep cooldown).
  if (isForce) {
    clearBlockedPrompts(entry);
    delete entry.pending_stale_step;
    entry.acked_stale_step = stepIdx;
    if (ceilingTok > 0 && ctx >= ceilingTok) {
      delete entry.pending_ceiling_step;
      delete entry.pending_ceiling_band;
      entry.acked_ceiling_band = Math.max(Math.trunc(Number(entry.acked_ceiling_band) || 0), ctx);
    }
    if (nudgeTok > 0 && ctx >= nudgeTok) {
      entry.nudged_band = Math.max(Math.trunc(Number(entry.nudged_band) || 0), nudgeTok);
    }
    entry.updated_at = nowTs;
    state[convId] = entry;
    saveState(statePath, state);
    return {};
  }

  // 1. Stale prompt-cache guard (default: non-blocking nudge; opt-in `block` hard-stop)
  const isStale =
    (staleMin1 > 0 && staleTok1 > 0 && idleMin >= staleMin1 && ctx >= staleTok1) ||
    (staleMin2 > 0 && staleTok2 > 0 && idleMin >= staleMin2 && ctx >= staleTok2);
  if (isStale) {
    if (staleCacheMode !== 'block') {
      if (entry.acked_stale_step !== stepIdx) {
        entry.acked_stale_step = stepIdx;
        if (transcriptRaw) entry.transcript_path = transcriptRaw;
        entry.updated_at = nowTs;
        state[convId] = entry;
        saveState(statePath, state);
        return makeBanner(
          `> **Stale prompt-cache nudge:** thread idle ${formatDuration(idleSec)} with ` +
            `${formatTokens(ctx)} tokens (likely cache miss). Consider \`/compact\` or opening a fresh thread and pasting \`!fork ${shortConvId(convId)}\`.`
        );
      }
    } else if (entry.pending_stale_step === stepIdx) {
      // User resent on the same step -> honor 1-shot override
      delete entry.pending_stale_step;
      entry.acked_stale_step = stepIdx;
      entry.updated_at = nowTs;
      state[convId] = entry;
      saveState(statePath, state);
      return {};
    } else if (entry.acked_stale_step !== stepIdx) {
      entry.pending_stale_step = stepIdx;
      recordBlockedPrompt(
        entry,
        userInput,
        stepIdx,
        `Stale prompt-cache (idle ${formatDuration(idleSec)} @ ${formatTokens(ctx)} tokens)`,
        transcriptRaw,
        attachments
      );
      entry.updated_at = nowTs;
      state[convId] = entry;
      saveState(statePath, state);
      return makeTerminate(
        `Stale prompt-cache guard: thread idle ${formatDuration(idleSec)} with ` +
          `${formatTokens(ctx)} tokens (likely cache miss — would re-read full context uncached).\n\n` +
          `Run /compact, resend (or prefix !force) to continue anyway, or open a fresh thread and paste:\n\n` +
          `!fork ${shortConvId(convId)}`
      );
    }
  }

  // 2. Context ceiling guard (default: non-blocking nudge; opt-in `block` hard-stop, +ceilingStep cooldown)
  if (ceilingTok > 0 && ctx >= ceilingTok) {
    const ackedBand = Math.trunc(Number(entry.acked_ceiling_band) || 0);
    const nextBand = ackedBand < ceilingTok ? ceilingTok : ackedBand + ceilingStep;
    if (ctx >= nextBand) {
      if (contextCeilingMode !== 'block') {
        entry.acked_ceiling_band = Math.max(nextBand, ctx);
        if (nudgeTok > 0) {
          entry.nudged_band = Math.max(Math.trunc(Number(entry.nudged_band) || 0), nudgeTok);
        }
        if (transcriptRaw) entry.transcript_path = transcriptRaw;
        entry.updated_at = nowTs;
        state[convId] = entry;
        saveState(statePath, state);
        return makeBanner(
          `> **Context ceiling nudge:** thread reached ${formatTokens(ctx)} tokens ` +
            `(above ${formatTokens(nextBand)} checkpoint). Consider \`/compact\` or opening a fresh thread and pasting \`!fork ${shortConvId(convId)}\`.`
        );
      }
      if (
        entry.pending_ceiling_step === stepIdx &&
        Math.trunc(Number(entry.pending_ceiling_band) || 0) === nextBand
      ) {
        // User resent on the same step -> promote override to acked band
        delete entry.pending_ceiling_step;
        delete entry.pending_ceiling_band;
        // Advance acked band to cover current context so override grants a full +ceilingStep cooldown
        entry.acked_ceiling_band = Math.max(nextBand, ctx);
        if (nudgeTok > 0) {
          entry.nudged_band = Math.max(Math.trunc(Number(entry.nudged_band) || 0), nudgeTok);
        }
        entry.updated_at = nowTs;
        state[convId] = entry;
        saveState(statePath, state);
        return {};
      }
      entry.pending_ceiling_step = stepIdx;
      entry.pending_ceiling_band = nextBand;
      recordBlockedPrompt(
        entry,
        userInput,
        stepIdx,
        `Context ceiling (${formatTokens(ctx)} tokens, above ${formatTokens(nextBand)})`,
        transcriptRaw,
        attachments
      );
      entry.updated_at = nowTs;
      state[convId] = entry;
      saveState(statePath, state);
      return makeTerminate(
        `Context ceiling guard: thread reached ${formatTokens(ctx)} tokens ` +
          `(above ${formatTokens(nextBand)} checkpoint).\n\n` +
          `Run /compact, resend (or prefix !force) to continue anyway, or open a fresh thread and paste:\n\n` +
          `!fork ${shortConvId(convId)}`
      );
    }
  }

  // 3. Non-blocking inline UI context nudge (zero tokens sent to model)
  if (nudgeTok > 0 && ctx >= nudgeTok && Math.trunc(Number(entry.nudged_band) || 0) < nudgeTok) {
    entry.nudged_band = nudgeTok;
    entry.updated_at = nowTs;
    state[convId] = entry;
    saveState(statePath, state);
    const ceilingNote =
      ceilingTok > 0
        ? ` (${contextCeilingMode === 'block' ? 'hard-stop reminder' : 'next checkpoint'} at ${formatTokens(ceilingTok)})`
        : '';
    return makeBanner(
      `> **Context nudge (${formatTokens(ctx)} tokens):** ` +
        `Good checkpoint to write a handoff artifact, run \`/compact\`, or start a fresh thread${ceilingNote}.`
    );
  }

  if (dirty) {
    entry.updated_at = nowTs;
    state[convId] = entry;
    saveState(statePath, state);
  }

  return {};
}

function main() {
  let payload = {};
  try {
    const raw = fs.readFileSync(0, 'utf8');
    payload = raw.trim() ? JSON.parse(raw) : {};
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      payload = {};
    }
  } catch {
    // Malformed stdin JSON fails open silently.
    process.stdout.write('{}\n');
    return;
  }

  try {
    const result = evaluate(payload);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (err) {
    // Fail open without wedging, but surface a zero-token UI banner on PreInvocation errors.
    if (payload.hookEventName === 'PreToolUse' || payload.toolCall) {
      process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n');
    } else {
      const msg = err && err.message ? err.message : String(err);
      process.stdout.write(
        JSON.stringify(
          makeBanner(`> **session-guard warning (failed open):** \`${msg}\``)
        ) + '\n'
      );
    }
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isDirectExecution()) {
  main();
}
