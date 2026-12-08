---
name: gemini-orchestrator
description: >
  Antigravity / Gemini orchestration: solo medium-tier default, high-tier
  design, bounded fast workers (<=3), Regression Fence, Diff Critic, No Silent
  Workarounds, and prompt-cache guardrails.
---

# Gemini Orchestrator (`gemini-orchestrator`)

Vendor-neutral Antigravity / Gemini orchestration balancing **zero regressions** with **prompt-cache and quota efficiency**. Default to **solo execution**; escalate to subagents only when complexity or true parallelism justifies it.

## 1. Tiered Execution Model

| Tier | Share | Pattern |
|---|---|---|
| **Tier 0** | ~10% | Fast / low-thinking tier for Q&A, single-file tweaks, and short commands. Inline; zero subagents. |
| **Tier 1** *(Default)* | ~70% | Balanced medium-tier **solo**. Read `.cache/codebase_index.md` + `docs/ai/` → state **Regression Fence** → implement → run **Diff Critic**. |
| **Tier 1.5** | ~15% | High-reasoning blueprint on disk → single medium-tier implementation pass → optional fast worker for mechanical tests/scripts. |
| **Tier 2** | ~5% | Artifact-first multi-worker pipeline (`<= 3` parallel workers) + mandatory final Diff Critic gate. |

**UI/UX Integrity:** Keep holistic layout and design composition in one primary builder pass rather than splitting cohesive UI across parallel fast workers.

## 2. Prompt-Cache, Quota & Context Guardrails

- **No uncapped burn or Carbon `inherit`:** Keep the coordinator on Neon (Low/Medium); pin workers explicitly (`gemini-4-hydrogen-high`, `flash`, `gemini-4-neon-medium`). Never launch unbounded swarms/`/teamwork`.
- **Worker caps:** `<= 3` parallel workers, `<= 30–40` tool calls/worker, `<= 2–3` waves before a checkpoint; kill finished workers promptly.
- **Carbon = synthesis, Hydrogen/Flash = seeking:** Use `flash`/Hydrogen `research` to gather a 1-page `file:line` digest so Carbon spends 3–8 turns on the spec; run mechanical edits on Hydrogen/Neon Medium.
- **Reuse-Before-Creating:** Check `.cache/codebase_index.md` and `docs/ai/` contracts before searching broadly or creating new primitives.
- **Clean Switch Rule:** Never switch models mid-thread on a large context (guaranteed 100% KV-cache miss). Step thinking level on the same model, or write a handoff artifact on disk and start a fresh thread when crossing `~180k–250k` tokens or switching models.
- **`/btw` side questions:** Use `/btw` strictly for read-only side questions sharing parent context — never for parallel file edits.

## 3. Regression Fence, No Silent Workarounds & Diff Critic

1. **Before editing:** State a 3–5 line **Regression Fence** listing existing behaviors, contracts, and invariants that must stay intact.
2. **No Silent Workarounds:** Never ship unflagged shims or shortcuts. Surface every workaround in closeout, link a tracking issue, and tag approved temporary ones `WORKAROUND(org/repo#N): ...`.
3. **After editing:** Run `contextuate debt-sweep --diff` and run a lightweight read-only critic pass reviewing **only `git diff` + the Regression Fence**.

## 4. Artifact-First Handoffs & Session Launch Spec

- Write detailed plans, audits, and verification logs to disk artifacts; return a concise 5–10 line summary, clickable file links, and open decisions/blockers.
- **Session Launch Spec:** Whenever suggesting a prompt for a new session or Clean Switch handoff, always prefix it with: **Project**, **Model & Thinking Level** (e.g., `Gemini 4 Neon (Medium)` / `gemini-4-neon-medium`), **Mode & Features** (`Solo` / `Subagents` / `Orchestrator`, plus any slash workflow like `/plan`, `/grill-me`, `/teamwork`, `/boost`, `/goal`), and a 1-line rationale—then offer to launch it on confirmation via `ctxu8 agy conversation create` (see `ctxu8-agy-conversations`).
