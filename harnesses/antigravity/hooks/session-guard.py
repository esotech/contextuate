#!/usr/bin/env python3
"""Antigravity PreInvocation lifecycle hook: prompt-cache & context-budget guard.

Contextuate v3 vendor-neutral, zero-dependency Python 3 hook.
Reads only the head (1 line) and tail (<= 64 KB) of `transcriptPath` (< 15 ms)
before the model API call runs on main-thread Turn 1 (`invocationNum == 1`):

  1. Stale Prompt-Cache Hard Stop (overridable):
     Stops BEFORE billing when a large thread has sat idle past the implicit
     KV-cache survival cliff (default: >= 60m idle @ >= 150k tokens, OR
     >= 120m idle @ >= 80k tokens).
  2. Context Ceiling Hard Stop (overridable):
     Stops BEFORE billing when active context crosses the ceiling band
     (default: 250k tokens, then every +100k step if overridden).
  3. Non-Blocking Context Nudge Banner:
     Emits a zero-token inline UI banner (`systemMessage: ""`,
     `metadata.user_markdown`) once when crossing the nudge threshold
     (default: 180k tokens), without interrupting execution or mutating cache.

Overrides & Safety:
  - Resend your message (1-shot retry on the same transcript step) to override
    a stale-cache or context-ceiling stop.
  - Prefix a message with `!force`, `--force`, or `/continue` to skip stops
    and record a full +100k cooldown anchored to current context.
  - `/compact` and `/btw` ALWAYS pass through unconditionally (state-free).
  - Subagents and mid-turn tool loops (`invocationNum > 1`) are skipped.
  - Fails open (`{}`) on any unexpected error so work is never wedged.
"""

from __future__ import annotations

import json
import os
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

STATE_PATH = Path(
    os.environ.get(
        "SESSION_GUARD_STATE_PATH",
        str(Path.home() / ".gemini" / "config" / "scripts" / ".session-guard-state.json"),
    )
)

SILENT_BYPASS_PREFIXES = ("/compact", "/btw")
FORCE_OVERRIDE_PREFIXES = ("!force", "--force", "/continue")
TAIL_READ_BYTES = 65536
MAX_STATE_ENTRIES = 200
SUBAGENT_SENDER_RE = re.compile(
    r"sender=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",
    re.IGNORECASE,
)


def env_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        return default


def is_disabled() -> bool:
    return os.environ.get("SESSION_GUARD_DISABLED", "").strip().lower() in (
        "1",
        "true",
        "yes",
    )


def matches_prefix(user_input: str, prefixes: tuple[str, ...]) -> bool:
    text = (user_input or "").strip().lower()
    if not text:
        return False
    for prefix in prefixes:
        if text == prefix or text.startswith(prefix + " ") or text.startswith(prefix + "\n"):
            return True
    return False


def format_duration(seconds: float) -> str:
    mins = int(max(0, seconds) // 60)
    if mins < 60:
        return f"{mins}m"
    hours, rem = divmod(mins, 60)
    return f"{hours}h {rem}m" if rem else f"{hours}h"


def format_tokens(tokens: int) -> str:
    if tokens >= 1000:
        return f"~{tokens // 1000}k"
    return str(tokens)


def is_subagent_transcript(path: Path, payload: dict) -> bool:
    if payload.get("isSubagent") or payload.get("parentConversationId"):
        return True
    try:
        with path.open("rb") as f:
            first_line = f.readline(8192).decode("utf-8", errors="ignore").strip()
        if not first_line:
            return False
        obj = json.loads(first_line)
        if obj.get("type") == "SYSTEM_MESSAGE" and obj.get("source") == "SYSTEM":
            content = obj.get("content") or ""
            if SUBAGENT_SENDER_RE.search(content):
                return True
    except Exception:
        return False
    return False


def read_last_planner_step(path: Path) -> dict | None:
    """Return {step_index, created_at_epoch, context_tokens, model} for the latest PLANNER_RESPONSE."""
    try:
        size = path.stat().st_size
        if size == 0:
            return None
        with path.open("rb") as f:
            if size > TAIL_READ_BYTES:
                f.seek(size - TAIL_READ_BYTES)
                f.readline()  # discard partial line
            chunk = f.read().decode("utf-8", errors="ignore")
    except Exception:
        return None

    for line in reversed(chunk.splitlines()):
        if '"PLANNER_RESPONSE"' not in line:
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if obj.get("type") != "PLANNER_RESPONSE":
            continue
        ts = obj.get("created_at")
        if not ts:
            continue
        try:
            dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
            epoch = dt.timestamp()
        except Exception:
            continue
        inp = int(obj.get("input_tokens") or 0)
        cr = int(obj.get("cache_read_tokens") or 0)
        return {
            "step_index": int(obj.get("step_index", -1)),
            "created_at_epoch": epoch,
            "context_tokens": inp + cr,
            "model": str(obj.get("model") or ""),
        }
    return None


def load_state(state_path: Path) -> dict:
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    return {}


def save_state(state_path: Path, state: dict) -> None:
    try:
        if len(state) > MAX_STATE_ENTRIES:
            ordered = sorted(
                state.items(),
                key=lambda kv: float(kv[1].get("updated_at", 0)) if isinstance(kv[1], dict) else 0.0,
                reverse=True,
            )
            state = dict(ordered[:MAX_STATE_ENTRIES])
        state_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
        tmp.replace(state_path)
    except Exception:
        pass


def make_terminate(message: str) -> dict:
    return {
        "injectSteps": [{"errorMessage": {"userMessage": message}}],
        "terminationBehavior": "terminate",
    }


def make_banner(markdown: str) -> dict:
    return {
        "injectSteps": [
            {
                "systemMessage": {
                    "systemMessage": "",
                    "metadata": {"user_markdown": markdown},
                }
            }
        ]
    }


def evaluate(
    payload: dict,
    *,
    now: float | None = None,
    state_path: Path = STATE_PATH,
) -> dict:
    if is_disabled():
        return {}

    # Only gate at the start of a user turn, never mid-tool-loop.
    inv_num = payload.get("invocationNum")
    if inv_num is not None:
        try:
            if int(inv_num) > 1:
                return {}
        except (TypeError, ValueError):
            pass

    user_input = payload.get("lastUserInput") or ""
    if matches_prefix(user_input, SILENT_BYPASS_PREFIXES):
        return {}
    is_force = matches_prefix(user_input, FORCE_OVERRIDE_PREFIXES)

    transcript_raw = (payload.get("transcriptPath") or "").strip()
    if not transcript_raw:
        return {}
    transcript_path = Path(transcript_raw)
    if not transcript_path.is_file():
        return {}

    if is_subagent_transcript(transcript_path, payload):
        return {}

    last = read_last_planner_step(transcript_path)
    if not last:
        return {}

    now_ts = time.time() if now is None else float(now)
    idle_sec = max(0.0, now_ts - last["created_at_epoch"])
    idle_min = idle_sec / 60.0
    ctx = last["context_tokens"]
    step_idx = last["step_index"]

    stale_min_1 = env_int("SESSION_GUARD_STALE_MIN_1", 60)
    stale_tok_1 = env_int("SESSION_GUARD_STALE_TOKENS_1", 150_000)
    stale_min_2 = env_int("SESSION_GUARD_STALE_MIN_2", 120)
    stale_tok_2 = env_int("SESSION_GUARD_STALE_TOKENS_2", 80_000)
    nudge_tok = env_int("SESSION_GUARD_NUDGE_TOKENS", 180_000)
    ceiling_tok = env_int("SESSION_GUARD_CEILING_TOKENS", 250_000)
    ceiling_step = max(10_000, env_int("SESSION_GUARD_CEILING_STEP", 100_000))

    conv_id = str(payload.get("conversationId") or transcript_raw)
    state = load_state(state_path)
    entry = state.get(conv_id) if isinstance(state.get(conv_id), dict) else {}
    dirty = False

    # If the user ran /compact and context shrank, reset nudge/ceiling bands cleanly.
    if entry.get("nudged_band") and ctx < nudge_tok:
        entry.pop("nudged_band", None)
        dirty = True
    if entry.get("acked_ceiling_band") and ctx < ceiling_tok:
        entry.pop("acked_ceiling_band", None)
        entry.pop("pending_ceiling_band", None)
        entry.pop("pending_ceiling_step", None)
        dirty = True

    # Explicit `!force` / `--force` / `/continue`: allow immediately AND record
    # the override for both stale-cache (this step) and context ceiling (+ceiling_step cooldown).
    if is_force:
        entry.pop("pending_stale_step", None)
        entry["acked_stale_step"] = step_idx
        if ceiling_tok > 0 and ctx >= ceiling_tok:
            entry.pop("pending_ceiling_step", None)
            entry.pop("pending_ceiling_band", None)
            entry["acked_ceiling_band"] = max(int(entry.get("acked_ceiling_band") or 0), ctx)
        if nudge_tok > 0 and ctx >= nudge_tok:
            entry["nudged_band"] = max(int(entry.get("nudged_band") or 0), nudge_tok)
        entry["updated_at"] = now_ts
        state[conv_id] = entry
        save_state(state_path, state)
        return {}

    # 1. Stale prompt-cache hard stop (highest immediate cost impact)
    is_stale = (idle_min >= stale_min_1 and ctx >= stale_tok_1) or (
        idle_min >= stale_min_2 and ctx >= stale_tok_2
    )
    if is_stale:
        if entry.get("pending_stale_step") == step_idx:
            # User resent on the same step -> honor 1-shot override
            entry.pop("pending_stale_step", None)
            entry["acked_stale_step"] = step_idx
            entry["updated_at"] = now_ts
            state[conv_id] = entry
            save_state(state_path, state)
            return {}
        if entry.get("acked_stale_step") != step_idx:
            entry["pending_stale_step"] = step_idx
            entry["updated_at"] = now_ts
            state[conv_id] = entry
            save_state(state_path, state)
            return make_terminate(
                f"Stale prompt-cache guard: thread idle {format_duration(idle_sec)} with "
                f"{format_tokens(ctx)} tokens (likely cache miss — would re-read full context uncached). "
                f"Start a fresh thread or run /compact, or resend your message (or prefix !force) to continue anyway."
            )

    # 2. Context ceiling hard stop (with +ceiling_step cooldown after override)
    if ceiling_tok > 0 and ctx >= ceiling_tok:
        acked_band = int(entry.get("acked_ceiling_band") or 0)
        next_band = ceiling_tok if acked_band < ceiling_tok else acked_band + ceiling_step
        if ctx >= next_band:
            if (
                entry.get("pending_ceiling_step") == step_idx
                and int(entry.get("pending_ceiling_band") or 0) == next_band
            ):
                # User resent on the same step -> promote override to acked band
                entry.pop("pending_ceiling_step", None)
                entry.pop("pending_ceiling_band", None)
                # Advance acked band to cover current context so override grants a full +ceiling_step cooldown
                entry["acked_ceiling_band"] = max(next_band, ctx)
                if nudge_tok > 0:
                    entry["nudged_band"] = max(int(entry.get("nudged_band") or 0), nudge_tok)
                entry["updated_at"] = now_ts
                state[conv_id] = entry
                save_state(state_path, state)
                return {}
            entry["pending_ceiling_step"] = step_idx
            entry["pending_ceiling_band"] = next_band
            entry["updated_at"] = now_ts
            state[conv_id] = entry
            save_state(state_path, state)
            return make_terminate(
                f"Context ceiling guard: thread reached {format_tokens(ctx)} tokens "
                f"(above {format_tokens(next_band)} checkpoint). "
                f"Write a handoff artifact and start a fresh thread or run /compact — "
                f"or resend your message (or prefix !force) to continue anyway."
            )

    # 3. Non-blocking inline UI context nudge (zero tokens sent to model)
    if nudge_tok > 0 and ctx >= nudge_tok and int(entry.get("nudged_band") or 0) < nudge_tok:
        entry["nudged_band"] = nudge_tok
        entry["updated_at"] = now_ts
        state[conv_id] = entry
        save_state(state_path, state)
        return make_banner(
            f"> **Context nudge ({format_tokens(ctx)} tokens):** "
            f"Good checkpoint to write a handoff artifact, run `/compact`, or start a fresh thread "
            f"(hard-stop reminder at {format_tokens(ceiling_tok)})."
        )

    if dirty:
        entry["updated_at"] = now_ts
        state[conv_id] = entry
        save_state(state_path, state)

    return {}


def main() -> None:
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        if not isinstance(payload, dict):
            payload = {}
        result = evaluate(payload)
        sys.stdout.write(json.dumps(result) + "\n")
    except Exception:
        # Fail-open so a hook error never wedges an interactive session.
        sys.stdout.write("{}\n")


if __name__ == "__main__":
    main()
