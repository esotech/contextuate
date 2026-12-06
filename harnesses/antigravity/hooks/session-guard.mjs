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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SILENT_BYPASS_PREFIXES = ['/compact', '/btw'];
const FORCE_OVERRIDE_PREFIXES = ['!force', '--force', '/continue'];
const HEAD_READ_BYTES = 8192;
const TAIL_READ_WINDOWS = [65536, 262144, 1048576];
const MAX_STATE_ENTRIES = 200;
const SUBAGENT_SENDER_RE =
  /sender=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function defaultStatePath() {
  const override = (process.env.SESSION_GUARD_STATE_PATH || '').trim();
  if (override) return override;
  return path.join(os.homedir(), '.gemini', 'config', 'scripts', '.session-guard-state.json');
}

function envInt(name, fallback) {
  const raw = (process.env[name] || '').trim();
  if (!raw || !/^-?\d+$/.test(raw)) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

function isDisabled() {
  const raw = (process.env.SESSION_GUARD_DISABLED || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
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

export function evaluate(payload, options = {}) {
  if (!payload || typeof payload !== 'object') return {};
  if (isDisabled()) return {};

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

  const transcriptRaw = String(payload.transcriptPath || '').trim();
  if (!transcriptRaw) return {};
  try {
    if (!fs.statSync(transcriptRaw).isFile()) return {};
  } catch {
    return {};
  }

  if (isSubagentTranscript(transcriptRaw, payload)) {
    return {};
  }

  const last = readLastPlannerStep(transcriptRaw);
  if (!last) return {};

  const nowTs = options.now === undefined || options.now === null ? Date.now() / 1000 : Number(options.now);
  const statePath = options.statePath || defaultStatePath();
  const idleSec = Math.max(0, nowTs - last.created_at_epoch);
  const idleMin = idleSec / 60;
  const ctx = last.context_tokens;
  const stepIdx = last.step_index;

  const staleMin1 = envInt('SESSION_GUARD_STALE_MIN_1', 60);
  const staleTok1 = envInt('SESSION_GUARD_STALE_TOKENS_1', 150_000);
  const staleMin2 = envInt('SESSION_GUARD_STALE_MIN_2', 120);
  const staleTok2 = envInt('SESSION_GUARD_STALE_TOKENS_2', 80_000);
  const nudgeTok = envInt('SESSION_GUARD_NUDGE_TOKENS', 180_000);
  const ceilingTok = envInt('SESSION_GUARD_CEILING_TOKENS', 250_000);
  const ceilingStep = Math.max(10_000, envInt('SESSION_GUARD_CEILING_STEP', 100_000));

  const convId = String(payload.conversationId || transcriptRaw);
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
      entry.updated_at = nowTs;
      state[convId] = entry;
      saveState(statePath, state);
      return makeTerminate(
        `Stale prompt-cache guard: thread idle ${formatDuration(idleSec)} with ` +
          `${formatTokens(ctx)} tokens (likely cache miss — would re-read full context uncached). ` +
          `Start a fresh thread or run /compact, or resend your message (or prefix !force) to continue anyway.`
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
      entry.updated_at = nowTs;
      state[convId] = entry;
      saveState(statePath, state);
      return makeTerminate(
        `Context ceiling guard: thread reached ${formatTokens(ctx)} tokens ` +
          `(above ${formatTokens(nextBand)} checkpoint). ` +
          `Write a handoff artifact and start a fresh thread or run /compact — ` +
          `or resend your message (or prefix !force) to continue anyway.`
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
  try {
    const raw = fs.readFileSync(0, 'utf8');
    let payload = raw.trim() ? JSON.parse(raw) : {};
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      payload = {};
    }
    const result = evaluate(payload);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch {
    // Fail-open so a hook error never wedges an interactive session.
    process.stdout.write('{}\n');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
