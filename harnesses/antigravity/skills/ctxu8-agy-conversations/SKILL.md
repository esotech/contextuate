---
name: ctxu8-agy-conversations
description: >
  Contextuate (ctxu8) Antigravity conversation CLI: surface-safe
  ConversationService CRUD (models, list, find, get, create, update, archive,
  unarchive, safe nonce delete, handoff copy) and Session Launch Spec.
---

# Antigravity Conversations (`contextuate agy conversation` / `ctxu8 agy conversation`)

Manage Antigravity conversations deterministically through the active surface's local `ConversationService` (`$ANTIGRAVITY_LS_ADDRESS` + `$ANTIGRAVITY_CSRF_TOKEN`).

## Surface-Safety & Direct Binary

- `ConversationService` targets whichever surface owns the calling session (`~/.gemini/antigravity/` in desktop, `~/.gemini/antigravity-cli/` in `agy` CLI / remote-control web). Never shell out to `agy` directly from desktop—that crosses surfaces and orphans history.
- **Zero-lookup binary:** Always invoke `~/.contextuate/bin/ctxu8` on macOS/Linux (`%USERPROFILE%\.contextuate\bin\ctxu8.cmd` on Windows). It is maintained automatically by `@esotech/contextuate` with a pinned Node binary and works in every non-login shell—never run `which`, `find`, or `bash -lc`.

## Commands

| Task | Command |
|---|---|
| List live models & thinking | `~/.contextuate/bin/ctxu8 agy conversation models [--json]` |
| List conversations | `~/.contextuate/bin/ctxu8 agy conversation list [--project <uuid>] [--include-archived] [--limit N]` |
| Find by UUID or ranked name | `~/.contextuate/bin/ctxu8 agy conversation find "<query\|uuid>" [--all] [--include-archived] [--json]` |
| Get metadata & runState | `~/.contextuate/bin/ctxu8 agy conversation get "<query\|uuid>" [--json]` |
| Create & start a session | `~/.contextuate/bin/ctxu8 agy conversation create --title "<t>" [--project <uuid>] [--model <m>] [--thinking <level>] [--prompt "<p>" \| --prompt-file <path>] [--no-provenance]` |
| Update annotations | `~/.contextuate/bin/ctxu8 agy conversation update "<query\|uuid>" [--title ...] [--pin\|--unpin] [--star\|--unstar] [--tags a,b] [--group id\|--clear-group]` |
| Archive / unarchive | `~/.contextuate/bin/ctxu8 agy conversation archive "<query\|uuid>"` / `unarchive "<query\|uuid>"` |
| Safe delete (two-step nonce) | `~/.contextuate/bin/ctxu8 agy conversation delete "<query\|uuid>"` → re-run with `--confirm <token>` |
| Handoff copy across projects | `~/.contextuate/bin/ctxu8 agy conversation copy "<query\|uuid>" --to-project <uuid> [--model <m>] [--thinking <level>] [--prompt "<p>"]` |

## Rules & Defaults

- **Clickable live-status links:** `create`, `copy`, `get`, and `find` return `markdownLink` (`[Title](conversation://<id>)`), `url`, `projectId`, and `source`. Always include `markdownLink` in your reply—Antigravity renders `conversation://` links as live-progress chips.
- **Session & project provenance:** With `--prompt` inside an active session (`$ANTIGRAVITY_CONVERSATION_ID`), `create` and `copy` prepend parent session ID, project ID, `conversation://` link, and artifact dir (opt out on `create` with `--no-provenance`).
- **Model & thinking resolution:** `create` and `copy` resolve `--model` + `--thinking` (`--effort`) against live `agy models`, defaulting to `gemini-4-neon-medium` (or `$AGY_DEFAULT_MODEL`).
- **Two-step delete safety:** `delete` requires a single-use, 5-minute `--confirm <token>` from `find` or unconfirmed `delete` (mode `0600` in `~/.cache/antigravity/conversation-confirm.json`, bound to `conversationId` + `$ANTIGRAVITY_LS_ADDRESS`).
- **Explicit user approval:** Never silently create or delete conversations—confirm with the user first.
- **Session Launch Spec:** When suggesting a new-session prompt, prefix **Project**, **Model + Thinking Level**, **Execution Mode / Slash Workflow** (`Solo` / `Subagents` / `/plan` / `/teamwork` / `/boost` / `/goal`), and a 1-line rationale—then offer `ctxu8 agy conversation create`.
