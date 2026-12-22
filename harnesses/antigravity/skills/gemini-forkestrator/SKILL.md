---
name: gemini-forkestrator
description: >
  Deterministic multi-phase session chaining for Antigravity via ctxu8 agy fork.
  Splits long rollouts into fresh phase conversations sharing one living plan
  and handoff under ~/.contextuate/forkestrator/<groupId>/.
---

# Gemini Forkestrator (`gemini-forkestrator`)

Run sequential multi-phase rollouts across **fresh Antigravity conversations** so each phase starts with `0` stale history, preserves KV-cache prefixes, and hands off a **living, reality-updated plan** instead of lossy compaction.

Each phase runs with `gemini-orchestrator`; `gemini-forkestrator` governs the **inter-phase chain** via `~/.contextuate/bin/ctxu8 agy fork`.

## 1. Storage Layout (Single Source of Truth)

Chain state lives in `~/.contextuate/forkestrator/<groupId>/` (never inside Phase 0's brain dir, which blocks peer `edit_file`):

- `manifest.json` — Metadata, `originSessionId`, `gateMode` (`auto` | `gated` Brief & Wait), phase ledger.
- `artifacts/spec.md` — Static architecture and phase breakdown (read on demand).
- `artifacts/handoff.md` — Compact living handoff + active guardrails (fits in 1 read).
- `sessions/<NN>-<sessionId>.json` (+ `.handoff.md` snapshot at each transition).

## 2. Lifecycle Protocol

### Phase 0 (Origin — Plan & Initialize)
1. Initialize the group:
   ```bash
   ~/.contextuate/bin/ctxu8 agy fork init --title "<Epic Title>" --phases <N> --worktree <path> --verify "<cmd>"
   ```
2. Write static architecture to `artifacts/spec.md` and Phase 1 entry instructions to `artifacts/handoff.md`.
3. Spawn Phase 1 atomically:
   ```bash
   ~/.contextuate/bin/ctxu8 agy fork next <groupId> --subtitle "<Phase 1 Scope>" [--model helium]
   ```

### Phase $k$ (Execute → Mutate Plan → Atomic Baton Pass)
1. **Entry:** Read `artifacts/handoff.md` first (`artifacts/spec.md` on demand). Verify branch/HEAD and preconditions.
2. **Execute:** Run Phase $k$ with `gemini-orchestrator` (solo default or `<= 3` workers; in a worktree use `workspace: "inherit"` with disjoint files).
3. **Phase 1 Smoke Gate:** Run a scoped integration smoke check in Phase 1 before scaling Phases $2..N$.
4. **Verify & Commit:** Run `contextuate debt-sweep --diff`, tests, and Diff Critic. **If failing, STOP and report** — never spawn Phase $k+1$ on broken state.
5. **Update & Spawn Atomically:** Rewrite Phase $k+1$ in `artifacts/handoff.md`, then run **`ctxu8 agy fork next`** as a **separate sequential step** (never in parallel with plan edits):
   ```bash
   ~/.contextuate/bin/ctxu8 agy fork next <groupId> --subtitle "<Next Scope>" --summary "<1-line done>" --discoveries "<guardrails>"
   ```
6. Link `[Phase k+1](conversation://<id>)` in your final reply.

### Final Phase (Closeout & History)
1. Update `artifacts/handoff.md` with final results (short-circuit early if all work/audits are done).
2. Close the group (`completed`, preserves artifacts, optional `--archive`):
   ```bash
   ~/.contextuate/bin/ctxu8 agy fork close <groupId> --summary "<final outcome>"
   ```

## 3. Deterministic CLI Commands & Config

- **Dynamic sub-phases (`depth=1`, non-recursive):** From a static phase (`depth=0`), run `ctxu8 agy fork expand [groupId] --add <N> --reason "<why>"` (caps: `maxExpansionsPerPhase=4`, `maxDynamicPhases=6`, `maxPhases`). Dynamic phases cannot expand further.
- Inspect / cleanup: `fork status [groupId] [--live]`, `fork list`, `fork search "<query>"`, `fork prune --older-than 30d [--dry-run] | --group <id>`.
- Config (`~/.contextuate/config.json`): `forkestrator.{defaultGateMode, maxPhases, maxExpansionsPerPhase, maxDynamicPhases, defaultModel, defaultThinking, snapshotHandoff, autoArchiveOnClose, requireCleanGit}`. Use `--model helium` for mechanical/test phases.
