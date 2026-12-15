---
name: ctxu8-agy-daemon
description: >
  Contextuate (ctxu8) Antigravity Remote Control daemon utilities: detached
  restart, update, status, and log inspection that survive daemon self-stop.
---

# Antigravity Remote Control Daemon (`contextuate agy` / `ctxu8 agy`)

Use `ctxu8 agy` (or `contextuate agy`) whenever restarting or updating the Antigravity Remote Control daemon from inside an active session. Running `agy remote-control stop && start` inline kills the language server process tree before `start` can execute; `ctxu8 agy` detaches a supervisor worker outside the daemon tree (`launchd` on macOS, transient `systemd-run --user` on Linux, detached Node.js process on Windows).

**Zero-lookup binary:** Always invoke `~/.contextuate/bin/ctxu8` on macOS/Linux (`%USERPROFILE%\.contextuate\bin\ctxu8.cmd` on Windows). It is maintained automatically by `@esotech/contextuate` with a pinned Node binary and works in every non-login shell—never run `which`, `find`, or `bash -lc`.

## Commands

| Task | Command |
|---|---|
| Read-only health check | `~/.contextuate/bin/ctxu8 agy status [--agy-bin <path>] [--log-file <path>]` |
| Detached restart (reload config, no update) | `~/.contextuate/bin/ctxu8 agy restart [--name <name>] [--session] [--delay <secs>] [--dry-run]` |
| Detached update + restart (`agy update`) | `~/.contextuate/bin/ctxu8 agy update [--name <name>] [--session] [--delay <secs>] [--dry-run]` |
| Tail restart worker log | `~/.contextuate/bin/ctxu8 agy logs [N] [--log-file <path>]` |

## Safety Notes

- Always prefer `--dry-run` first when verifying the resolved launcher, binary path, and instance name on a new host.
- Use `--sync` only from an external local terminal—never from inside a session hosted by the Remote Control daemon.
- Single-instance lock prevents overlapping restarts; check `ctxu8 agy status` or `ctxu8 agy logs` to verify completion.
