# Autonomous turns

Claude Code can start a turn without an ACP prompt, for example when a peer
message arrives. A client can request a stable ID for that turn by setting
`_meta.claudeCode.autonomousTurns: true` in its initialize capabilities
(`clientCapabilities` on ACP v1, `capabilities` on ACP v2). The adapter echoes
the flag in its own capabilities when it accepts the opt-in.

- ACP v1 sends `async_task_spawned` with `taskType: "turn"`. The terminal
  `async_task_state_update` names the same `asyncTaskId`.
- ACP v2 includes `_meta.claudeCode.autonomousTurnId` on the session's
  `state_update` from the start of the turn through its terminal `idle`. An
  active turn also includes its ID in the resume snapshot and `session/status`.

The opt-in is independent of JetBrains AIR. The client's usual tool call
format and background task reporting apply.
