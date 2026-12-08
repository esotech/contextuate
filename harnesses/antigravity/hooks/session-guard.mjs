#!/usr/bin/env node
/**
 * Antigravity PreInvocation lifecycle hook: prompt-cache & context-budget guard.
 *
 * Contextuate v3 vendor-neutral, zero-dependency Node.js 26 LTS ESM hook.
 * Reads only the head (1 line, <= 8 KB) and tail (<= 64 KB) of `transcriptPath`
 * before the model API call runs on main-thread Turn 1 (`invocationNum == 1`):
 *
 *   1. Stale Prompt-Cache Hard Stop (overridable):
 *      Stops BEFORE billing when a large thread has sat idle past the implicit
 *      KV-cache survival cliff (default: >= 60m idle @ >= 150k tokens, OR
 *      >= 120m idle @ >= 80k tokens).
 *   2. Context Ceiling Hard Stop (overridable):
 *      Stops BEFORE billing when active context crosses the ceiling band
 *      (default: 250k tokens, then every +100k step if overridden).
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

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SILENT_BYPASS_PREFIXES = ['/compact', '/btw', '/handoff'];
const FORCE_OVERRIDE_PREFIXES = ['!force', '--force', '/continue'];
const FORK_PREFIXES = ['!fork', '!handoff'];
const MAX_BLOCKED_PROMPTS = 5;
const HEAD_READ_BYTES = 8192;
const TAIL_READ_WINDOWS = [65536, 262144, 1048576];
const MAX_STATE_ENTRIES = 200;
const SUBAGENT_SENDER_RE =
  /sender=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const ORCHESTRATOR_RE = /(?:^|\s)\/?gemini-orchestrator\b/i;
const FANOUT_CMD_RE = /(?:^|\s)\/(teamwork|swarm)(?=\s|$)/i;
const CARBON_HIGH_RE = /carbon.*(?:medium|high|xhigh)/i;
const HIGH_BURN_MODEL_RE = /(?:carbon|neon.*(?:high|xhigh)|xhigh)/i;
const GUARD_PROTECTED_RE =
  /(?:\.gemini\/config\/(?:scripts\/session-guard\.mjs|scripts\/\.session-guard-state\.json|hooks\.json)|\.contextuate\/(?:config|session-guard)\.json)/i;
const GUARD_PROTECTED_CLI_RE =
  /\b(?:contextuate|ctxu8)(?:\.mjs|\.cmd)?\s+(?:config\b|hooks\s+uninstall\b)/i;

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

function defaultStatePath() {
  const override = (process.env.SESSION_GUARD_STATE_PATH || '').trim();
  if (override) return override;
  return path.join(os.homedir(), '.gemini', 'config', 'scripts', '.session-guard-state.json');
}

function defaultConfigPath() {
  const override = (process.env.SESSION_GUARD_CONFIG_PATH || process.env.CONTEXTUATE_CONFIG_PATH || '').trim();
  if (override) return override;
  const rootCfg = path.join(os.homedir(), '.contextuate', 'config.json');
  if (fs.existsSync(rootCfg)) return rootCfg;
  return path.join(os.homedir(), '.contextuate', 'session-guard.json');
}

function loadConfig(configPath) {
  try {
    const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) {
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
        };
      }
      if (data.sessionGuard && typeof data.sessionGuard === 'object' && !Array.isArray(data.sessionGuard)) {
        return data.sessionGuard;
      }
      return data;
    }
  } catch {}
  return {};
}

function resolveInt(envName, cfgVal, fallback) {
  const raw = (process.env[envName] || '').trim();
  if (raw && /^-?\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  if (typeof cfgVal === 'number' && Number.isSafeInteger(cfgVal)) return cfgVal;
  return fallback;
}

function resolveBool(envName, cfgVal, fallback) {
  const raw = (process.env[envName] || '').trim().toLowerCase();
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true;
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false;
  if (typeof cfgVal === 'boolean') return cfgVal;
  return fallback;
}

function isDisabled(cfg = {}) {
  return resolveBool('SESSION_GUARD_DISABLED', cfg.disabled, false);
}

function isModelGuardEnabled(cfg = {}) {
  return resolveBool('SESSION_GUARD_MODEL_GUARD', cfg.modelGuard, true);
}

function isFanoutGuardEnabled(cfg = {}) {
  return resolveBool('SESSION_GUARD_FANOUT_GUARD', cfg.fanoutGuard, true);
}

function isTamperGuardEnabled(cfg = {}) {
  return resolveBool('SESSION_GUARD_TAMPER_GUARD', cfg.tamperGuard, true);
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

function stripMatchedPrefix(userInput, prefixes) {
  const raw = String(userInput || '').trim();
  const lower = raw.toLowerCase();
  for (const prefix of prefixes) {
    if (lower === prefix) return '';
    if (lower.startsWith(`${prefix} `) || lower.startsWith(`${prefix}\n`)) {
      return raw.slice(prefix.length).trim();
    }
  }
  return raw;
}

function recordBlockedPrompt(entry, userInput, stepIdx, reason) {
  const trimmed = String(userInput || '').trim();
  if (entry.blocked_step !== stepIdx) {
    entry.blocked_step = stepIdx;
    entry.pending_blocked_prompts = [];
  }
  if (!Array.isArray(entry.pending_blocked_prompts)) {
    entry.pending_blocked_prompts = [];
  }
  if (trimmed && !entry.pending_blocked_prompts.includes(trimmed)) {
    entry.pending_blocked_prompts.push(trimmed);
    if (entry.pending_blocked_prompts.length > MAX_BLOCKED_PROMPTS) {
      entry.pending_blocked_prompts = entry.pending_blocked_prompts.slice(-MAX_BLOCKED_PROMPTS);
    }
  }
  if (reason) {
    entry.blocked_reason = reason;
  }
}

function clearBlockedPrompts(entry) {
  delete entry.pending_blocked_prompts;
  delete entry.blocked_reason;
  delete entry.blocked_step;
}

function buildForkPrompt({ conversationId, transcriptPath, blockedReason, blockedPrompts, extraNote }) {
  const shortId = String(conversationId || 'previous').slice(0, 8);
  const lines = [
    '## Session Handoff (Forked via `!fork`)',
    `- **Previous conversation:** [${shortId}](conversation://${conversationId})`,
  ];
  if (blockedReason) {
    lines.push(`- **Reason:** ${blockedReason}`);
  }
  if (transcriptPath) {
    lines.push(
      `- **Previous transcript:** \`${transcriptPath}\` *(inspect only the tail if needed — do not re-read the full log)*`
    );
  }

  const allPrompts = [...(Array.isArray(blockedPrompts) ? blockedPrompts : [])];
  if (extraNote && !allPrompts.includes(extraNote)) {
    allPrompts.push(extraNote);
  }
  if (allPrompts.length > 0) {
    lines.push('', '### Resume Task (Previously Blocked Message' + (allPrompts.length > 1 ? 's' : '') + ')');
    for (const msg of allPrompts) {
      lines.push(`> ${msg.replace(/\r?\n/g, '\n> ')}`);
    }
  }
  return lines.join('\n');
}

export function invokeForkCli(conversationId, prompt, options = {}) {
  const args = [
    'agy',
    'conversation',
    'copy',
    conversationId,
    '--model',
    'neon',
    '--thinking',
    'medium',
    '--prompt',
    prompt,
    '--json',
  ];
  const platform = options.platform || process.platform;
  const execDir = options.execDir || path.dirname(process.execPath);
  const currentPath = options.envPath !== undefined ? options.envPath : (process.env.PATH || '');
  const pathParts = currentPath ? currentPath.split(path.delimiter).filter(Boolean) : [];
  const childPath = execDir && !pathParts.includes(execDir)
    ? [execDir, ...pathParts].join(path.delimiter)
    : currentPath;
  const childEnv = { ...process.env, PATH: childPath };

  const names = platform === 'win32'
    ? ['ctxu8.cmd', 'contextuate.cmd', 'ctxu8', 'contextuate']
    : ['ctxu8', 'contextuate'];
  const bins = [
    ...(execDir ? names.map((name) => path.join(execDir, name)) : []),
    ...names,
  ];
  const runExecFile = options.execFile || execFileSync;

  let lastErr = null;
  for (const bin of bins) {
    try {
      const out = runExecFile(bin, args, {
        encoding: 'utf8',
        timeout: 10_000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv,
        ...(platform === 'win32' && bin.toLowerCase().endsWith('.cmd') ? { shell: true } : {}),
      });
      const parsed = JSON.parse(String(out || '').trim());
      const newId = parsed.conversationId || parsed.id || (parsed.conversation && parsed.conversation.id);
      if (newId) return { ok: true, newConversationId: String(newId) };
    } catch (err) {
      lastErr = err;
    }
  }
  return { ok: false, error: lastErr ? String(lastErr.message || lastErr) : 'CLI unavailable' };
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback busy-wait only if SharedArrayBuffer is unavailable.
    }
  }
}

export function resolveCliSurfaceContext(transcriptPath, conversationId) {
  const norm = String(transcriptPath || '').replace(/\\/g, '/');
  const marker = '/antigravity-cli/';
  const idx = norm.indexOf(marker);
  if (idx === -1) return null;
  const appDataDir = norm.slice(0, idx + marker.length - 1);
  const result = { appDataDir, projectId: '', cwd: '' };
  if (!conversationId) return result;

  const dbPath = path.join(appDataDir, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return result;
  try {
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db
        .prepare('SELECT project_id, workspace_uris FROM conversation_summaries WHERE conversation_id = ?')
        .get(conversationId);
      if (row) {
        if (row.project_id) result.projectId = String(row.project_id).trim();
        if (row.workspace_uris) {
          const uris = JSON.parse(String(row.workspace_uris));
          if (Array.isArray(uris) && uris.length > 0 && typeof uris[0] === 'string') {
            result.cwd = uris[0].startsWith('file://') ? fileURLToPath(uris[0]) : uris[0];
          }
        }
      }
    } finally {
      db.close();
    }
  } catch {
    // Best-effort lookup; fall back to default project/cwd if unavailable.
  }
  return result;
}

export function invokeAgyCliFork({ prompt, projectId = '', cwd = '', model = 'gemini-4-neon-medium', options = {} }) {
  const platform = options.platform || process.platform;
  const home = options.home || os.homedir();
  const candidates = options.agyBins || (
    platform === 'win32'
      ? ['agy.exe', 'agy', path.join(home, '.local', 'bin', 'agy.exe')]
      : [
          path.join(home, '.local', 'bin', 'agy'),
          '/usr/local/bin/agy',
          '/opt/homebrew/bin/agy',
          'agy',
        ]
  );

  const agyBin = candidates.find((bin) => !path.isAbsolute(bin) || fs.existsSync(bin));
  if (!agyBin) {
    return { ok: false, error: 'agy binary not found' };
  }

  const args = ['-p', prompt, '--model', model, '--output-format', 'stream-json'];
  if (projectId) args.push('--project', projectId);

  const runSpawn = options.spawn || spawn;
  const pollMs = options.pollMs ?? 50;
  const timeoutMs = options.timeoutMs ?? 4000;
  const outFile = path.join(os.tmpdir(), `ctxu8-agy-fork-${process.pid}-${Date.now()}.jsonl`);

  let outFd = null;
  try {
    outFd = fs.openSync(outFile, 'w', 0o600);
    const spawnOpts = {
      detached: true,
      stdio: ['ignore', outFd, 'ignore'],
      ...(cwd && fs.existsSync(cwd) ? { cwd } : {}),
    };
    const child = runSpawn(agyBin, args, spawnOpts);
    if (child && typeof child.unref === 'function') child.unref();

    let detectedId = '';
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      let persisted = false;
      try {
        const content = fs.readFileSync(outFile, 'utf8');
        for (const line of content.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const evt = JSON.parse(trimmed);
            const newId =
              evt.conversation_id ||
              (evt.result && evt.result.conversation_id) ||
              (evt.step_update && evt.step_update.conversation_id);
            if (newId) detectedId = String(newId);
            if (
              (evt.event === 'step_update' &&
                evt.step_update &&
                evt.step_update.step_type === 'user_input' &&
                evt.step_update.state === 'DONE') ||
              evt.event === 'result'
            ) {
              persisted = true;
            }
          } catch {
            // Incomplete JSON line; keep waiting.
          }
        }
      } catch {
        // Ignore transient read errors while child starts.
      }
      if (detectedId && persisted) {
        return { ok: true, newConversationId: detectedId };
      }
      if (child && child.exitCode !== null && child.exitCode !== undefined) {
        break;
      }
      sleepSync(pollMs);
    }
    if (detectedId) {
      return { ok: true, newConversationId: detectedId };
    }
    return { ok: false, error: 'timed out waiting for agy init conversation_id' };
  } catch (err) {
    return { ok: false, error: err ? String(err.message || err) : 'agy spawn failed' };
  } finally {
    if (outFd !== null) {
      try {
        fs.closeSync(outFd);
      } catch {
        // Ignore close error.
      }
    }
  }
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

function evaluatePreToolUse(payload, cfg = {}) {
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

  if (!isFanoutGuardEnabled(cfg)) return { decision: 'allow' };
  const parentModel = String(payload.modelName || '').trim();
  const parentIsCarbon = /carbon/i.test(parentModel);

  if (name === 'invoke_subagent') {
    const reqModel = String(args.Model || 'inherit').trim().toLowerCase();
    if (parentIsCarbon && (reqModel === '' || reqModel === 'inherit' || reqModel === 'pro')) {
      return {
        decision: 'deny',
        reason:
          `Quota guard: parent session is on ${parentModel}. ` +
          `Do not spawn invoke_subagent with Model="${reqModel || 'inherit'}" (silently inherits Carbon). ` +
          `Re-invoke with Model="flash" (or "flash_lite" for trivial lookups), OR use ` +
          `swarm(action="add", model="gemini-4-hydrogen-high") / swarm(action="add", model="gemini-4-neon-medium") ` +
          `when you need a specific Gemini 4 model pinned.`,
      };
    }
    return { decision: 'allow' };
  }

  if (name === 'swarm' && String(args.action || '').toLowerCase() === 'add') {
    const rawModel = String(args.model || '').trim();
    const isInherit = !rawModel || rawModel.toLowerCase() === 'inherit';
    const effectiveModel = isInherit ? parentModel : rawModel;
    const effectiveIsCarbon = /carbon/i.test(effectiveModel);

    if (effectiveIsCarbon) {
      const detail = isInherit
        ? `parent session is on ${parentModel} and swarm(action="add") omitted \`model\` (or used "inherit"), which would silently inherit Carbon.`
        : `swarm(action="add") requested Carbon (${effectiveModel}), which is blocked for swarm workers to prevent quota burn.`;
      return {
        decision: 'deny',
        reason:
          `Quota guard: ${detail} ` +
          `Explicitly pin model="gemini-4-hydrogen-high" (cheapest for code/tests) or "gemini-4-neon-medium" for swarm workers.`,
      };
    }
    return { decision: 'allow' };
  }

  return { decision: 'allow' };
}

export function evaluate(payload, options = {}) {
  if (!payload || typeof payload !== 'object') return {};
  const cfg = loadConfig(options.configPath || defaultConfigPath());
  if (payload.hookEventName === 'PreToolUse' || payload.toolCall) {
    if (cfg.preToolUseEnabled === false) return { decision: 'allow' };
    return evaluatePreToolUse(payload, cfg);
  }
  if (isDisabled(cfg) || cfg.preInvocationEnabled === false) return {};

  // Only gate at the start of a user turn, never mid-tool-loop.
  const invNum = payload.invocationNum;
  if (invNum !== undefined && invNum !== null) {
    const parsedInv = Number(invNum);
    if (Number.isFinite(parsedInv) && Math.trunc(parsedInv) > 1) {
      return {};
    }
  }

  const userInput = payload.lastUserInput || '';
  if (matchesPrefix(userInput, SILENT_BYPASS_PREFIXES)) {
    return {};
  }
  const isForce = matchesPrefix(userInput, FORCE_OVERRIDE_PREFIXES);
  const isFork = matchesPrefix(userInput, FORK_PREFIXES);
  const hasOrchestrator = ORCHESTRATOR_RE.test(userInput);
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

  // `!fork` / `!handoff`: spin up a fresh handoff thread seeded with stacked blocked prompts (0 LLM tokens).
  if (isFork) {
    const state = loadState(statePath);
    const existing = state[convId];
    const entry = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {};
    const extraNote = stripMatchedPrefix(userInput, FORK_PREFIXES);
    const blockedPrompts = Array.isArray(entry.pending_blocked_prompts) ? entry.pending_blocked_prompts : [];
    const prompt = buildForkPrompt({
      conversationId: convId,
      transcriptPath: transcriptRaw,
      blockedReason: entry.blocked_reason || 'Manual handoff via !fork',
      blockedPrompts,
      extraNote,
    });

    const hasDirectLsEnv = Boolean(
      (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim() &&
        (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim()
    );

    clearBlockedPrompts(entry);
    delete entry.pending_stale_step;
    delete entry.pending_ceiling_step;
    delete entry.pending_model_guard;
    delete entry.pending_fanout_guard;
    entry.updated_at = nowTs;
    state[convId] = entry;
    saveState(statePath, state);

    let res = null;
    if (options.forkConversation) {
      res = options.forkConversation(convId, prompt);
    } else if (hasDirectLsEnv) {
      res = invokeForkCli(convId, prompt);
    } else {
      const cliCtx = resolveCliSurfaceContext(transcriptRaw, convId);
      if (cliCtx) {
        const agyForkFn = options.agyFork || invokeAgyCliFork;
        res = agyForkFn({
          prompt,
          projectId: cliCtx.projectId,
          cwd: cliCtx.cwd,
          options: options.agyForkOptions || {},
        });
      } else {
        res = {
          ok: false,
          error: 'ANTIGRAVITY_LS_ADDRESS/ANTIGRAVITY_CSRF_TOKEN are not exposed to PreInvocation hooks on this surface',
        };
      }
    }

    if (res && res.ok && res.newConversationId) {
      const countNote = blockedPrompts.length
        ? ` Seeded with ${blockedPrompts.length} previously blocked message${blockedPrompts.length > 1 ? 's' : ''} and a pointer back to this conversation.`
        : ' Seeded with a pointer back to this conversation.';
      return makeTerminate(
        `**Forked to a fresh thread:** [Open handoff thread](conversation://${res.newConversationId})\n\n` +
          `${countNote.trim()} (0 tokens spent here. If the link or sidebar hasn't loaded yet, wait a few seconds and refresh.)`
      );
    }
    return makeTerminate(
      `Could not auto-fork (${(res && res.error) || 'unknown error'}).\n\n` +
        `Start a fresh thread manually on **Gemini 4 Neon (Medium)** and paste:\n\n\`\`\`markdown\n${prompt}\n\`\`\``
    );
  }

  // Pre-turn model & multi-agent fan-out guards (fire even on Turn 1 before any tokens are billed).
  const needsModelGuard =
    isModelGuardEnabled(cfg) && isCarbonHighModel(activeModel) && !hasOrchestrator;
  const needsFanoutGuard =
    isFanoutGuardEnabled(cfg) && Boolean(fanoutCmd) && !hasOrchestrator;

  if (needsModelGuard || needsFanoutGuard) {
    const state = loadState(statePath);
    const existing = state[convId];
    const entry = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {};

    if (isForce) {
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
          recordBlockedPrompt(entry, userInput, stepIdx, `Multi-agent fan-out guard (/${fanoutCmd})`);
          entry.updated_at = nowTs;
          state[convId] = entry;
          saveState(statePath, state);
          const modelNote = activeModel
            ? ` Current model: \`${activeModel}\`${isHighBurnModel(activeModel) ? ' (high-burn tier!)' : ''}.`
            : '';
          return makeTerminate(
            `Multi-agent quota guard (\`/${fanoutCmd}\`):${modelNote}\n\n` +
              `Why this is blocked: \`/${fanoutCmd}\` spawns multiple parallel agents that inherit the parent model ` +
              `and thinking level by default and can run uncapped multi-wave loops (100+ turns per worker). ` +
              `Running \`/${fanoutCmd}\` on Carbon High or Neon High — or without explicit worker model pinning — ` +
              `can burn a weekly quota in a single session.\n\n` +
              `Recommended instead:\n` +
              `- Start on **Gemini 4 Neon (Low or Medium)** and invoke \`/gemini-orchestrator\` (caps at <= 3 concurrent workers, pins execution workers to Hydrogen/Neon, and uses artifact-first handoffs).\n` +
              `- Or explicitly pin worker models (e.g. \`gemini-4-hydrogen-high\`) and wave caps in your prompt.\n\n` +
              `Options: reply \`!fork\` to open a fresh Neon Medium thread with your prompt, or prefix \`!force\` (or resend) to proceed anyway.`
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
          recordBlockedPrompt(entry, userInput, stepIdx, `High-burn model guard (${activeModel})`);
          entry.updated_at = nowTs;
          state[convId] = entry;
          saveState(statePath, state);
          return makeTerminate(
            `High-burn model guard (\`${activeModel}\` without \`/gemini-orchestrator\`):\n\n` +
              `Why this is blocked: Running the main thread on **Carbon (High)** bills thinking/output tokens at 5x input ` +
              `($20/1M output) AND every \`invoke_subagent\`, \`/swarm\`, or \`/teamwork\` worker defaults to \`Model: inherit\` — ` +
              `silently multiplying Carbon (High) across every spawned agent and burning weekly quota at breakneck speed.\n\n` +
              `Recommended instead:\n` +
              `- Switch the main thread to **Gemini 4 Neon (Low)** or **Neon (Medium)** and use \`/gemini-orchestrator\`.\n` +
              `- Let the orchestrator delegate a **single bounded** \`Carbon (High)\` planning/audit pass that writes an artifact, then execute on \`Hydrogen\` / \`Neon\`.\n\n` +
              `Options: reply \`!fork\` to open a fresh Neon Medium thread with your prompt, or prefix \`!force\` (or resend) to proceed anyway.`
          );
        }
      }
    }
  }

  if (!last) return {};

  const idleSec = Math.max(0, nowTs - last.created_at_epoch);
  const idleMin = idleSec / 60;
  const ctx = last.context_tokens;

  const staleMin1 = resolveInt(
    'SESSION_GUARD_STALE_MIN_1',
    cfg.staleCacheLargeThreadIdleMinutes ?? cfg.staleMin1,
    60
  );
  const staleTok1 = resolveInt(
    'SESSION_GUARD_STALE_TOKENS_1',
    cfg.staleCacheLargeThreadMinTokens ?? cfg.staleTokens1,
    150_000
  );
  const staleMin2 = resolveInt(
    'SESSION_GUARD_STALE_MIN_2',
    cfg.staleCacheMediumThreadIdleMinutes ?? cfg.staleMin2,
    120
  );
  const staleTok2 = resolveInt(
    'SESSION_GUARD_STALE_TOKENS_2',
    cfg.staleCacheMediumThreadMinTokens ?? cfg.staleTokens2,
    80_000
  );
  const nudgeTok = resolveInt(
    'SESSION_GUARD_NUDGE_TOKENS',
    cfg.contextNudgeTokens ?? cfg.nudgeTokens,
    180_000
  );
  const ceilingTok = resolveInt(
    'SESSION_GUARD_CEILING_TOKENS',
    cfg.contextCeilingTokens ?? cfg.ceilingTokens,
    250_000
  );
  const ceilingStep = Math.max(
    10_000,
    resolveInt('SESSION_GUARD_CEILING_STEP', cfg.contextCeilingStepTokens ?? cfg.ceilingStep, 100_000)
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

  // 1. Stale prompt-cache hard stop (highest immediate cost impact)
  const isStale =
    (idleMin >= staleMin1 && ctx >= staleTok1) ||
    (idleMin >= staleMin2 && ctx >= staleTok2);
  if (isStale) {
    if (entry.pending_stale_step === stepIdx) {
      // User resent on the same step -> honor 1-shot override
      delete entry.pending_stale_step;
      entry.acked_stale_step = stepIdx;
      entry.updated_at = nowTs;
      state[convId] = entry;
      saveState(statePath, state);
      return {};
    }
    if (entry.acked_stale_step !== stepIdx) {
      entry.pending_stale_step = stepIdx;
      recordBlockedPrompt(
        entry,
        userInput,
        stepIdx,
        `Stale prompt-cache (idle ${formatDuration(idleSec)} @ ${formatTokens(ctx)} tokens)`
      );
      entry.updated_at = nowTs;
      state[convId] = entry;
      saveState(statePath, state);
      return makeTerminate(
        `Stale prompt-cache guard: thread idle ${formatDuration(idleSec)} with ` +
          `${formatTokens(ctx)} tokens (likely cache miss — would re-read full context uncached). ` +
          `Reply \`!fork\` to open a fresh handoff thread with your message, run \`/compact\`, ` +
          `or resend (or prefix \`!force\`) to continue anyway.`
      );
    }
  }

  // 2. Context ceiling hard stop (with +ceilingStep cooldown after override)
  if (ceilingTok > 0 && ctx >= ceilingTok) {
    const ackedBand = Math.trunc(Number(entry.acked_ceiling_band) || 0);
    const nextBand = ackedBand < ceilingTok ? ceilingTok : ackedBand + ceilingStep;
    if (ctx >= nextBand) {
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
        `Context ceiling (${formatTokens(ctx)} tokens, above ${formatTokens(nextBand)})`
      );
      entry.updated_at = nowTs;
      state[convId] = entry;
      saveState(statePath, state);
      return makeTerminate(
        `Context ceiling guard: thread reached ${formatTokens(ctx)} tokens ` +
          `(above ${formatTokens(nextBand)} checkpoint). ` +
          `Reply \`!fork\` to open a fresh handoff thread with your message, run \`/compact\`, ` +
          `or resend (or prefix \`!force\`) to continue anyway.`
      );
    }
  }

  // 3. Non-blocking inline UI context nudge (zero tokens sent to model)
  if (nudgeTok > 0 && ctx >= nudgeTok && Math.trunc(Number(entry.nudged_band) || 0) < nudgeTok) {
    entry.nudged_band = nudgeTok;
    entry.updated_at = nowTs;
    state[convId] = entry;
    saveState(statePath, state);
    return makeBanner(
      `> **Context nudge (${formatTokens(ctx)} tokens):** ` +
        `Good checkpoint to write a handoff artifact, run \`/compact\`, or start a fresh thread ` +
        `(hard-stop reminder at ${formatTokens(ceilingTok)}).`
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
