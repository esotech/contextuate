---
name: claude-orchestrator
description: >
  Claude Code orchestration: Sonnet solo default, Opus for architecture, Haiku
  for bounded read-only scouts (<=3), Regression Fence, Diff Critic, No Silent
  Workarounds, and Clean Switch cache discipline.
---

# Claude Orchestrator (`claude-orchestrator`)

Vendor-neutral Claude Code orchestration balancing **zero regressions** with **5m/1h prompt-cache efficiency**. Default to **solo execution**; spawn subagents only when bounded parallelism or read-only review pays for itself.

## 1. Tiered Execution Model

| Tier | Model Role | Pattern |
|---|---|---|
| **Tier 0** | Fast / Haiku | Quick lookups, single-file edits, short read-only checks. Inline; zero subagents. |
| **Tier 1** *(Default)* | Balanced / Sonnet (Solo) | Features, bug fixes, refactors. Read `.cache/codebase_index.md` + `docs/ai/` → **Regression Fence** → build solo → **Diff Critic**. |
| **Tier 1.5** | Opus Plan → Sonnet Build | Write a 1-page design artifact with Opus, then execute cleanly in a fresh Sonnet session. |
| **Tier 2** | Bounded Multi-Agent | At most `<= 3` parallel subagents with disjoint file ownership + read-only Diff Critic pass. |

## 2. Prompt-Cache & Context Guardrails

- **5m / 1h cache cliff:** Avoid sending follow-up prompts on idle `>= 150k`-token sessions past the cache TTL. Run `/compact` or hand off to a fresh session.
- **Clean Switch Rule:** Never switch models mid-thread on a large context (100% prefix cache miss). Write a concise handoff note to disk and open a fresh session for the new model.
- **Static prefix:** Never edit `AGENTS.md`, `CLAUDE.md`, or skill frontmatter mid-session unless immediately restarting.
- **Reuse-Before-Creating:** Inspect `.cache/codebase_index.md` and `docs/ai/` before adding new helpers or abstractions.

## 3. Regression Fence, No Silent Workarounds & Diff Critic

1. **Before editing:** State a 3–5 line **Regression Fence** of existing behaviors and invariants that must stay intact.
2. **No Silent Workarounds:** Surface every temporary shim in closeout, link a tracking issue, and annotate code with `WORKAROUND(org/repo#N): ...`.
3. **After editing:** Run `contextuate debt-sweep --diff` and perform a read-only **Diff Critic** pass reviewing only `git diff` against the Regression Fence.

## 4. Subagent Hygiene & Session Launch Spec

- Keep canonical subagents in `.agents/agents/<id>.md` (never declare `tools:` frontmatter; use `disallowedTools: [Edit, Write]` for read-only critics).
- Keep subagent return payloads concise (5–10 lines + file paths + open decisions).
- **Session Launch Spec:** Whenever suggesting a prompt for a new session or Clean Switch handoff, always prefix it with: **Project**, **Model & Effort** (`Haiku` / `Sonnet` / `Opus`), **Mode & Features** (`Solo` / `Plan Mode` / `Subagents` / `Agent Teams`), and a 1-line rationale.
