---
name: gemini-orchestrator
description: >
  Antigravity / Gemini orchestration: solo medium-tier default, high-tier
  design, bounded fast workers (<=3), Regression Fence, Diff Critic, No Silent
  Workarounds, and prompt-cache guardrails.
---

# Gemini Orchestrator (`gemini-orchestrator`)

Antigravity / Gemini orchestration balancing **zero regressions** with **prompt-cache and quota efficiency**. Default to **solo execution**; escalate to subagents only when complexity or true parallelism justifies it.

## 1. Tiered Execution Model

| Tier | Share | Pattern |
|---|---|---|
| **Tier 0** | ~10% | `gemini-helium-medium` or `gemini-4-neon-low` inline for Q&A, single-file tweaks, and short commands; zero subagents. |
| **Tier 1** *(Default)* | ~70% | `gemini-4-neon-medium` **solo** (or `gemini-helium-high` for fast, well-scoped edits/tests). Read `.cache/codebase_index.md` + `docs/ai/` → **Regression Fence** → implement → **Diff Critic**. |
| **Tier 1.5** | ~15% | Blueprint (`Carbon High` / `Neon XHigh`) on disk → `Neon Medium` pass or native **Orchestrator** (`Neon` planner + `Helium` executor) → optional `Helium` test worker. |
| **Tier 2** | ~5% | Artifact-first multi-worker pipeline (`<= 3` parallel `gemini-helium-high` / `xhigh` workers) + mandatory Diff Critic gate. |

**UI/UX Integrity:** Keep cohesive layout/design in one primary builder pass rather than splitting across parallel workers.

## 2. Prompt-Cache, Quota & Context Guardrails

- **No uncapped burn or Carbon `inherit`:** Keep coordinator on Neon (Low/Medium); pin workers explicitly (`gemini-helium-high`, `gemini-helium-medium`, `gemini-helium-xhigh` for sweeps, `flash`, `gemini-4-neon-medium`). Helium IDs omit `-4-` (`gemini-helium-*`, never `gemini-4-helium-*`). Never launch unbounded swarms/`/teamwork`.
- **Worker caps:** `<= 3` parallel workers, `<= 30–40` tool calls/worker, `<= 2–3` waves before checkpoint; kill finished workers promptly.
- **Carbon = synthesis, Helium/Flash = seeking & execution:** Use `flash`/Helium `research` for a 1-page `file:line` digest so Carbon spends 3–8 turns on the spec; run edits, tests, and sweeps on Helium (`High`/`XHigh`) or Neon Medium.
- **Reuse-Before-Creating:** Check `.cache/codebase_index.md` and `docs/ai/` before searching broadly or creating new primitives.
- **Clean Switch Rule:** Never switch models mid-thread on a large context (100% KV-cache miss). Step thinking on the same model, or write an artifact on disk and start a fresh thread when crossing `~180k–250k` tokens or switching models.
- **`/btw`:** Strictly for read-only side questions sharing parent context — never parallel edits.

## 3. Regression Fence, No Silent Workarounds & Diff Critic

1. **Before editing:** State a 3–5 line **Regression Fence** of existing behaviors and invariants that must stay intact.
2. **No Silent Workarounds:** Surface every workaround in closeout, link an issue, and tag approved temporary ones `WORKAROUND(org/repo#N): ...`.
3. **After editing:** Run `contextuate debt-sweep --diff` and a read-only critic pass reviewing **only `git diff` + Regression Fence**.

## 4. Artifact-First Handoffs & Session Launch Spec

- Write plans, audits, and logs to disk artifacts; return a 5–10 line summary, clickable file links, and open decisions.
- **Session Launch Spec:** Prefix new-session or Clean Switch prompts with **Project**, **Model & Thinking** (e.g., `Gemini 4 Neon (Medium)` / `gemini-4-neon-medium`, or `Gemini Helium (High)` / `gemini-helium-high`), **Mode & Features** (`Solo` / `Subagents` / `Orchestrator` / `/plan` / `/grill-me` / `/teamwork` / `/boost` / `/goal`), and a 1-line rationale—then offer `ctxu8 agy conversation create`.
