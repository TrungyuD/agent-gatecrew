---
name: resume
description: Continue an Gatecrew item after a session was closed, compacted or interrupted. Use when the user wants to pick up earlier Gatecrew work.
argument-hint: "[item id]"
---

# Resume an item

1. Run `gatecrew resume $ARGUMENTS`. It prints the step, files, recent messages between agents and uncommitted work. Trust these files over anything you or an agent remembers.
2. If `item.running` is set, check whether that process is alive (`ps -p <pid>`). If it is, wait for it. If not, the job died without a result. Go by `item.running.kind`:
   - `review`: run that review again (`gatecrew review`, or `gatecrew ui` when the gate is `ui`).
   - `test` or `e2e`: run `gatecrew test <id>` or `gatecrew e2e <id>` again.
   - `deliver`: the push or the pull request may already exist. Run `gatecrew deliver <id>` again: it finds its own pull request instead of opening a second one. If it refuses, tell the user what it says.
3. At step `sync`, an update without a `result` may have been sent just before the session ended. Look at the ticket or page before sending it again.
4. If there is uncommitted work in the worktree, read it before deciding; do not discard it.
5. Tell the user in two lines where the item stands and what comes next.
6. Invoke the `gatecrew:run` skill's rules and continue at that step. Spawn new agents from the files; an agent from the old session may repeat its old report instead of answering.
