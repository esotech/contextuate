---
name: gemini-forkestrator
description: >
  Deterministic multi-phase session chaining for Antigravity via ctxu8 agy fork.
  Splits long rollouts into fresh phase conversations sharing one living plan
  and handoff under ~/.contextuate/forkestrator/<groupId>/.
---

# Gemini Forkestrator (`gemini-forkestrator`)

Run sequential multi-phase rollouts across **fresh Antigravity conversations** so each phase starts with `0` stale history, preserves KV-cache prefixes, and hands off a **living plan** instead of lossy compaction.

Each phase runs with `gemini-orchestrator`; `gemini-forkestrator` governs the **inter-phase chain** via `~/.contextuate/bin/ctxu8 agy fork`.

## 1. Storage Layout

State lives in `~/.contextuate/forkestrator/<groupId>/` (never Phase 0's brain dir, which blocks peer `edit_file`):

- `manifest.json` — Metadata, `originSessionId`, `gateMode` (`auto` | `gated` Brief & Wait), phase ledger, summaries, steering queue.
- `artifacts/spec.md` — Static architecture & phase plan (read on demand).
- `artifacts/handoff.md` — Compact living handoff + active guardrails (1 read).
- `sessions/<NN>-<sessionId>.json` (+ `.handoff.md` snapshot per transition).

## 2. Lifecycle Protocol

### Phase 0 (Origin — Plan, Spawn & Optional Control Center)
1. Initialize on the current thread (becomes Phase 0; live title auto-updates `▶ P<k>` / `⏸ P<k>` / `✖ P<k>` / `✓`):
   ```bash
   ~/.contextuate/bin/ctxu8 agy fork init --title "<Epic>" --phases <N> --worktree <path> --verify "<cmd>"
   ```
2. Write `artifacts/spec.md` and Phase 1 instructions in `artifacts/handoff.md`, then spawn Phase 1:
   ```bash
   ~/.contextuate/bin/ctxu8 agy fork next <groupId> --subtitle "<Phase 1>" [--model helium]
   ```
3. **Optional Control Center Watch:** Run `ctxu8 agy fork watch <groupId> --live --since <cursor>` in the background (`WaitMsBeforeAsync: 500`). It polls at 0 LLM tokens and wakes Origin only on transitions/stalls with a compact Phase Index (`[Phase k](conversation://<id>)`) + summaries. Re-arm until `done`.

### Phase $k$ (Execute → Mutate Plan → Atomic Baton Pass)
1. **Entry:** Read `artifacts/handoff.md` first (`spec.md` on demand). Verify branch/HEAD.
2. **Execute & Verify:** Run with `gemini-orchestrator` (`<= 3` workers; `workspace: "inherit"` in worktrees). Run Phase 1 smoke gate, `debt-sweep --diff`, tests, Diff Critic. **If blocked/failing, run `ctxu8 agy fork report <groupId> --status blocked --summary "<1-line>"` and STOP.**
3. **Advance Atomically:** Update `artifacts/handoff.md`, then run `fork next` as a **separate sequential step** with a compact `--summary`:
   ```bash
   ~/.contextuate/bin/ctxu8 agy fork next <groupId> --subtitle "<Next>" --summary "<1-line>" --discoveries "<guardrails>"
   ```
4. **Final Phase (or Early Closeout):** Update `artifacts/handoff.md` and run `ctxu8 agy fork close <groupId> --summary "<outcome>"`.

## 3. Controls & Config

- **Dynamic expand (`depth=1`, non-recursive):** `fork expand [groupId] --add <N> --reason "<why>"` (caps: `maxExpansionsPerPhase=4`, `maxDynamicPhases=6`, `maxPhases`).
- **Control from Origin:** `fork steer [groupId] --phase <N|next|all> --note "<directive>"` (phase-targeted; never leaks to wrong phase), `fork pause [--hard]` / `resume` / `abort`, `fork gate <auto|gated>`.
- **Inspect / prune:** `fork status [groupId] [--live]`, `fork list`, `fork search "<q>"`, `fork prune --older-than 30d | --group <id>`.
- **Config (`~/.contextuate/config.json`):** `forkestrator.{defaultGateMode, maxPhases, maxExpansionsPerPhase, maxDynamicPhases, defaultModel, defaultThinking, snapshotHandoff, autoArchiveOnClose, stampTitlesOnClose, requireCleanGit, watchMode, watchIntervalSeconds, watchTimeoutMinutes, originTitleStatus, maxSummaryChars}`.
