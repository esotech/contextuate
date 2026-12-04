# Prompt-Caching & Context Hygiene Standard (`standard/PROMPT-CACHING.md`)

Modern LLM coding sessions rely heavily on **prefix KV-caching** (both implicit and explicit). A single uncached turn on a 250k–400k token thread can cost 10x more than a cached turn and introduce significant latency.

## 1. Empirical KV-Cache Survival Curve

Measurements across 18,000+ real agentic coding turns show a steep implicit cache survival cliff as threads sit idle:

| Idle Duration Since Last Turn | Observed Cache Hit Rate | Guidance |
|---|---|---|
| `0 – 5 min` | **98.4%** | Active working window; keep iterating in the same thread. |
| `5 – 30 min` | **~75 – 85%** | Usually warm; safe for moderate threads. |
| `30 – 120 min` | **~50%** | High risk of full cache eviction on threads `>= 150k` tokens. |
| `> 120 min` | **6.9%** | Near-certain full cache miss; start a fresh thread or `/compact`. |

**Takeaway:** Returning to a 200k+ token thread after lunch or overnight and sending "looks good, now add tests" silently re-bills the entire conversation uncached.

## 2. Static Prefix Rules

Prefix caches hash from byte 0 of the system prompt forward. Any mutation near the start of the prompt invalidates 100% of the downstream cache on the next turn.

1. **Never edit `AGENTS.md` or global instruction files mid-session** unless you intend to start a fresh thread immediately after.
2. **Never edit skill `SKILL.md` frontmatter (`name`, `description`) mid-session** — harnesses inject the full skill catalog into the system prompt prefix.
3. **Never inject dynamic timestamps, random IDs, or volatile git status** into `AGENTS.md` or hook `systemMessage` payloads.
4. **Use zero-token UI banners for nudges** where supported (e.g., Antigravity `systemMessage: ""` with `metadata.user_markdown`) so warnings reach the human without mutating the model prompt.

## 3. Reload Tiers

Understand when harness configuration changes take effect and when they bust cache:

| Tier | What Changed | Effect on Active Thread |
|---|---|---|
| **Tier 0 (Zero-cost)** | Workspace source files, `.cache/codebase_index.md`, `docs/ai/*` (on-demand) | No prefix mutation; cache stays hot. |
| **Tier 1 (Prefix-busting)** | Root `AGENTS.md`, global rules, skill frontmatter, MCP tool schemas | Invalidates prompt cache on next turn (if reloaded live) or next session. |
| **Tier 2 (Session-boundary)** | Model switch, harness restart, hook registration | Always starts a fresh cache prefix. |

## 4. The Clean Switch Rule

- **Never switch models mid-thread** on a large context (switching models is a guaranteed 100% KV-cache miss).
- If a harness supports adjustable reasoning/thinking effort on the **same** model, step effort up or down without changing the model.
- When transitioning from planning to implementation across different model tiers — or when a thread crosses `180k – 250k` tokens — write a concise handoff artifact to disk (decisions, file paths, Regression Fence, remaining steps) and start a **fresh thread**.

## 5. Deterministic Runtime Enforcement (`session-guard`)

Prose guidelines alone cannot stop a human from accidentally replying to a 3-hour-old 300k-token thread. Contextuate v3 enforces these thresholds deterministically via per-harness pre-call hooks:

- **Stale-Cache Hard Stop (pre-call, zero billing):**
  - Default thresholds: `idle >= 60m` at `>= 150k` tokens, OR `idle >= 120m` at `>= 80k` tokens.
- **Context Ceiling Hard Stop (pre-call, zero billing):**
  - Default ceiling: `>= 250k` tokens (with `+100k` step cooldown if overridden).
- **Non-Blocking Context Nudge:**
  - Default nudge: `>= 180k` tokens (emitted once per band, zero tokens sent to the model).
- **Clean Overrides:**
  - Resend the same message (1-shot override on the same transcript step).
  - Prefix with `!force`, `--force`, or `/continue`.
  - `/compact` and `/btw` always bypass unconditionally.

Install per harness with `contextuate hooks install --harness <name>`.
