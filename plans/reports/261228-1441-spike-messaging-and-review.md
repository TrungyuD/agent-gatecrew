# Phase 1: results of the risk spike

**Conclusion:** direct messages between agents, review by Carbon and review by Codex all work. One point is still unchecked: an interactive Teams session, which needs the user to trust the folder.

Environment: Claude Code 2.1.358, Codex CLI 0.180.0, agy 1.6.4, 28 December 2026. Each trial ran only once, so this says nothing yet about long-term reliability.

## Checked

- **Direct messages:** passed, with `claude -p` and the Agent Teams variable on. alpha sent `PING-7` to beta, and beta answered `PONG-7` straight to alpha; the lead relayed nothing.
- **Hook that records messages:** passed. `PreToolUse` and `PostToolUse` see `SendMessage`, with the sender (`agent_id`, `agent_type`), the recipient and the content.
- **Hook that blocks a push:** passed. A subagent's push command was blocked with exit code 2 and a reason. The trial repository had no remote, so nothing could have been pushed.
- **Closing and reopening a session (`-p --resume`):** partly passed. The lead could call alpha again from the transcript, but alpha repeated its old report instead of answering the new question. The state must live in files and not in an agent's memory.
- **Carbon High:** passed. Exit code 0 after 251 seconds, first line `REJECT`, all 3 seeded bugs found, no files changed in the worktree. That it changed nothing this time does not mean agy is prevented from writing.
- **Codex:** passed once credit was available again. Exit code 0 after 42 seconds, first line `REJECT`, all 3 seeded bugs found, worktree unchanged. The two attempts before that ran out of credit: exit code 1 and an empty report; this case is now a test of the bridge.

## Not checked

- **Interactive Teams, `AskUserQuestion`, `TeammateIdle`:** Claude Code stopped at the folder trust dialog. That is the user's decision, so it was not answered for them.

## Effect on the design

- The bridge must keep the CLI's real exit code and refuse an empty report.
- Hooks recognise an agent by `agent_type`; the lead does not have this field.
- Review timeouts must be counted in minutes: a diff of only about 20 lines took more than 4 minutes.
- `--allowedTools` should be written as `--allowedTools=...`.
