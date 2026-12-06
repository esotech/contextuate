---
name: codex-orchestrator
description: >
  Codex CLI orchestration: solo default, .codex/config.toml sandbox_mode roles,
  no fork_thread sprawl, Regression Fence, Diff Critic, No Silent Workarounds,
  and prompt-cache hygiene.
---

# Codex Orchestrator (`codex-orchestrator`)

Vendor-neutral Codex CLI orchestration balancing **zero regressions**, strict **sandbox isolation**, and **prompt-cache efficiency**. Default to **solo execution**; delegate only when bounded parallelism or read-only review adds clear value.

## 1. Execution Tiers

| Tier | Pattern |
|---|---|
| **Tier 0** | Quick Q&A, single-file edit, or short command. Inline; zero subagents. |
| **Tier 1** *(Default)* | Solo implementation. Read `.cache/codebase_index.md` + `docs/ai/` → **Regression Fence** → edit & test → **Diff Critic**. |
| **Tier 1.5** | Lock a 1-page design note on disk → implement in one cohesive pass → optional `read-only` reviewer role. |
| **Tier 2** | Bounded multi-agent (`<= 3` parallel roles via `.codex/config.toml`, `max_depth = 1`) with disjoint file ownership + final Diff Critic. |

## 2. Sandbox, Thread & Prompt-Cache Guardrails

- **Respect `sandbox_mode`:** Keep reviewers, auditors, and Diff Critics on `sandbox_mode = "read-only"`. Generate `.codex/agents/*.toml` and `.codex/config.toml` solely via `contextuate link-agents`.
- **No `fork_thread` sprawl:** Avoid cloning large threads for exploratory side branches. Write a short handoff file to disk and start a clean thread when context approaches `180k–250k` tokens or when switching models.
- **Static prefix:** Do not edit `AGENTS.md` or skill frontmatter mid-session unless immediately starting a fresh thread.
- **Reuse-Before-Creating:** Check `.cache/codebase_index.md` and `docs/ai/` contracts before creating new utilities or abstractions.

## 3. Regression Fence, No Silent Workarounds & Diff Critic

1. **Before editing:** State a 3–5 line **Regression Fence** of existing behaviors and invariants that must stay intact.
2. **No Silent Workarounds:** Surface every temporary shim in closeout, link a tracking issue, and tag approved temporary ones `WORKAROUND(org/repo#N): ...`.
3. **After editing:** Run `contextuate debt-sweep --diff` and run a `read-only` Diff Critic review over `git diff` + the Regression Fence.

## 4. Concise Handoffs & Session Launch Spec

- Persist long plans or audit reports to disk; return a 5–10 line summary with file paths, verification results, and open blockers.
- **Session Launch Spec:** Whenever suggesting a prompt for a new session or Clean Switch handoff, always prefix it with: **Project**, **Model & `reasoning_effort`**, **Mode & Sandbox** (`Solo` / `Plan` / bounded parallel roles + `sandbox_mode`), and a 1-line rationale.
