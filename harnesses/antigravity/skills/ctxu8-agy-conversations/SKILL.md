---
name: ctxu8-agy-conversations
description: >
  Start a new session/thread/chat, or list, find, rename, pin, star, archive,
  delete, and hand off Antigravity conversations via ctxu8 (with project
  lookup). Supersedes the built-in conversations skill.
---

# Antigravity Conversations (`ctxu8 agy conversation`)

Manage Antigravity sessions, threads, and conversations via the active surface's local `ConversationService` (`$ANTIGRAVITY_LS_ADDRESS` + `$ANTIGRAVITY_CSRF_TOKEN`).

## Precedence & Binary

- **Supersedes built-in `conversations`:** Always prefer `~/.contextuate/bin/ctxu8 agy conversation` over built-in `conversations` (`curl`)—adds project lookup, live model resolution, provenance, `conversation://` chips, date-stamping, and two-step delete safety.
- **Surface-safe:** Targets whichever surface owns the calling session (`~/.gemini/antigravity/` desktop vs. `~/.gemini/antigravity-cli/` CLI/web). Never shell out to `agy` from desktop.
- **Zero-lookup binary:** Always call `~/.contextuate/bin/ctxu8` (`%USERPROFILE%\.contextuate\bin\ctxu8.cmd` on Windows) directly—never run `which`, `find`, or `bash -lc`.

## Commands

| Task | Command (`~/.contextuate/bin/ctxu8 agy conversation ...`) |
|---|---|
| List / search projects | `projects [query] [--include-sidecar] [--json]` |
| List live models | `models [--json]` |
| List conversations | `list [--project <name\|path\|uuid>] [--include-archived] [--limit N]` |
| Find by UUID or name | `find "<query\|uuid>" [--all] [--include-archived] [--json]` |
| Get metadata & state | `get "<query\|uuid>" [--json]` |
| Start a new session | `create --title "<t>" [--project <name\|path\|uuid>] [--model <m>] [--thinking <lvl>] [--prompt "<p>" \| --prompt-file <path>] [--no-provenance]` |
| Update annotations | `update "<query\|uuid>" [--title ...] [--pin\|--unpin] [--star\|--unstar] [--tags a,b] [--group id\|--clear-group]` |
| Archive / unarchive | `archive "<query\|uuid>"` / `unarchive "<query\|uuid>"` |
| Safe delete (nonce) | `delete "<query\|uuid>"` → re-run with `--confirm <token>` |
| Date-stamp / carry title | `stamp "<query\|uuid>" [--mode range\|last\|created] [--archive] [--to <id>\|--to-current] [--keep-existing]` |
| Handoff across projects | `copy "<query\|uuid>" --to-project <name\|path\|uuid> [--model <m>] [--thinking <lvl>] [--stamp-source [mode]] [--archive-source]` |

## Rules & Defaults

- **Project lookup:** `--project` / `--to-project` resolve project names, folder names/paths, or UUIDs from `~/.gemini/config/projects/*.json` + surface cache; omitting `--project` on `create` defaults to `$ANTIGRAVITY_PROJECT_ID`.
- **Clickable links:** `create`, `copy`, `get`, and `find` return `markdownLink` (`[Title](conversation://<id>)`)—always include it so Antigravity renders a live-progress chip.
- **Provenance:** With `--prompt` inside an active session (`$ANTIGRAVITY_CONVERSATION_ID`), `create` and `copy` prepend parent ID, project ID, `conversation://` link, and artifact dir (`--no-provenance` to skip).
- **Models:** `--model` + `--thinking` (`--effort`) resolve against live `agy models`; defaults to `gemini-4-neon-medium` (or `$AGY_DEFAULT_MODEL`).
- **Delete safety & approval:** `delete` requires a 5-minute single-use `--confirm <token>` (bound to `conversationId` + `$ANTIGRAVITY_LS_ADDRESS`). Never silently create or delete—confirm with the user first.
- **Session Launch Spec:** When proposing a new-session prompt, prefix **Project**, **Model + Thinking**, **Mode/Slash** (`Solo` / `Subagents` / `/plan` / `/teamwork` / `/boost` / `/goal`), and a 1-line rationale—then offer `ctxu8 agy conversation create`.
