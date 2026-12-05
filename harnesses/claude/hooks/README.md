# Claude Code Lifecycle Hooks (`harnesses/claude/hooks/`)

Claude Code registers user-turn lifecycle hooks in `~/.claude/settings.json` under `hooks.UserPromptSubmit`.

## Planned Adapter: `UserPromptSubmit` Session Guard

Unlike Antigravity (`PreInvocation` with `terminationBehavior: "terminate"` and `metadata.user_markdown`), Claude Code's `UserPromptSubmit` hook receives JSON on stdin (`session_id`, `transcript_path`, `prompt`) and blocks a turn by returning:

```json
{
  "decision": "block",
  "reason": "Stale prompt-cache guard: thread idle 1h 15m with ~185k tokens. Run /compact, start a fresh session, or resend with !force."
}
```

### Target Configuration (`~/.claude/settings.json`)

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node ~/.claude/scripts/session-guard-claude.mjs",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

A dedicated zero-dependency Node.js `session-guard-claude.mjs` adapter reading Claude Code JSONL transcripts (checking 5-minute / 1-hour cache TTL cliffs and context ceiling bands) is tracked as a follow-up to v3.0.0. Run `contextuate hooks status` to inspect installed hooks per harness.
