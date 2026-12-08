---
name: ctxu8-agy-conversations
description: >
  Contextuate (ctxu8) Antigravity conversation CLI: surface-safe
  ConversationService CRUD (models, list, find, get, create, update, archive,
  unarchive, safe nonce delete, handoff copy) and Session Launch Spec.
---

# Antigravity Conversations (`contextuate agy conversation` / `ctxu8 agy conversation`)

Manage Antigravity conversations deterministically through the active surface's local `ConversationService` (`$ANTIGRAVITY_LS_ADDRESS` + `$ANTIGRAVITY_CSRF_TOKEN`).

## Surface-Safety Invariant

`ConversationService` always targets whichever surface owns the calling session (`~/.gemini/antigravity/` in the desktop app, `~/.gemini/antigravity-cli/` in `agy` CLI / remote-control web). Never shell out to `agy` directly from inside the desktop app to create sessions—that crosses surfaces and orphans history.

## Commands

| Task | Command |
|---|---|
| List live models & thinking levels | `ctxu8 agy conversation models [--json]` |
| List conversations | `ctxu8 agy conversation list [--project <uuid>] [--include-archived] [--limit N]` |
| Find by UUID or ranked name | `ctxu8 agy conversation find "<query\|uuid>" [--all] [--include-archived] [--json]` |
| Get metadata & runState | `ctxu8 agy conversation get "<query\|uuid>" [--json]` |
| Create & start a session | `ctxu8 agy conversation create --title "<t>" [--project <uuid>] [--model <m>] [--thinking <level>] [--prompt "<p>" \| --prompt-file <path>] [--no-provenance]` |
| Update annotations | `ctxu8 agy conversation update "<query\|uuid>" [--title ...] [--pin\|--unpin] [--star\|--unstar] [--tags a,b] [--group id\|--clear-group]` |
| Archive / unarchive | `ctxu8 agy conversation archive "<query\|uuid>"` / `unarchive "<query\|uuid>"` |
| Safe delete (two-step nonce) | `ctxu8 agy conversation delete "<query\|uuid>"` → re-run with `--confirm <token>` |
| Handoff copy across projects | `ctxu8 agy conversation copy "<query\|uuid>" --to-project <uuid> [--model <m>] [--thinking <level>] [--prompt "<p>"]` |

## Rules & Defaults

- **Clickable live-status links:** `create`, `copy`, `get`, and `find` return `markdownLink` (`[Title](conversation://<id>)`), `url`, `projectId`, and `source` metadata. Always share `markdownLink` in your reply to the user—Antigravity renders `conversation://` links as clickable live-progress chips with an animated status view.
- **Session & project provenance:** When `--prompt` is supplied inside an active session (`$ANTIGRAVITY_CONVERSATION_ID`), `create` (and `copy`) automatically prepend originating session ID, project ID, `conversation://` link, and artifact dir so the child session can tie back and search prior context (opt out on `create` with `--no-provenance`).
- **Model & thinking resolution:** `create` and `copy` resolve `--model` + `--thinking` (`--effort`) dynamically against live `agy models`, defaulting to `gemini-4-neon-medium` (or `$AGY_DEFAULT_MODEL`) when omitted.
- **Two-step delete safety:** `delete` refuses without a single-use, 5-minute `--confirm <token>` issued by `find` or an unconfirmed `delete` preview (stored mode `0600` in `~/.cache/antigravity/conversation-confirm.json`, bound to `conversationId` + `$ANTIGRAVITY_LS_ADDRESS`).
- **Explicit user approval:** Never silently create or delete conversations—always confirm with the user first.
- **Session Launch Spec:** Whenever suggesting a prompt for a new session, prefix it with **Project**, **Model + Thinking Level**, **Execution Mode / Slash Workflow** (`Solo` / `Subagents` / `/plan` / `/teamwork` / `/boost` / `/goal`), and a 1-line rationale—then offer to spawn it via `ctxu8 agy conversation create`.
