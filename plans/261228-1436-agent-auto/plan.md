# Agent Auto: a Claude Code plugin from brainstorm to PR

This is the original plan. The project was later renamed Gatecrew, so `agent-auto` and `aa` below are its earlier names.

**Outcome:** a lead coordinates, agents message each other directly, hard gates are reviewed by Codex or agy, and the state lives in files.
**Not included:** a dashboard that needs a server, approving gates on the dashboard, automatic merge or deploy, rewriting the `ak-*` skills.

## Architecture
- The plugin is the root of this repository; its Node scripts need no external libraries.
- Each item has a folder `.agent-auto/items/<id>/` in the target project: state, plan, messages, reports. Only the `aa` script may move a step.
- Agent Teams is the message channel. Teams needs an interactive session and an environment variable; the plugin only checks and explains, and you turn it on.
- Teammates may not survive closing a session, so the lead rebuilds them from the files.
- Agents: planner, researcher, coder, tester, debugger, reviewer, QA. The lead is the main session.
- Agents message each other directly to ask, hand over and challenge. Changing scope, moving a step and closing a finding go through the lead.
- The dashboard is a local file, `.agent-auto/dashboard.html`, for viewing only; the script writes it again after every state change.
- The artifact is optional and off by default. Each project has exactly one link: the first share creates it and saves its id in `.agent-auto/`, and later shares always update it. If the link is broken or access is lost, stop and ask you; never create a new link silently.

## Phases
1. **Risk spike.** Two teammates message each other; close and reopen the session; check whether hooks see `SendMessage`, `AskUserQuestion` and push commands; Codex and agy review a diff with seeded bugs. If direct messages are unreliable, the lead relays them, and you are told before work continues.
2. **State machine.** Commands to create an item, show the state, move a step and resume. A step is refused when evidence is missing. Generate the local dashboard (running items, step, gates, fix rounds, messages, what waits for you), with unit tests.
3. **Review bridge.** A script calls Codex or agy with a timeout. A result counts only when the real exit code is 0, the report is not empty and the first line is `APPROVE` or `REJECT`. agy runs in a temporary worktree and is checked for changed files.
4. **Agents, skills and hooks.** Commands `/agent-auto:run`, `status`, `resume`, `init`; message rules; hooks that record messages, record your approval answers, and block a push or PR before approval. The hooks guard against mistakes and are not an absolute security layer.
5. **One full local run** on a sample repository with seeded bugs, including an interruption and a resume.
6. **GitHub:** take an issue, push, and open a PR after you approve. **Artifact:** `/agent-auto:share` publishes the dashboard to the single link, only when you call it and have previewed the content. Includes a README for installing and using the plugin.

## Gate rules
- Plan, money flows, migrations, deploy and rollback, final gate: Codex `gpt-6.3-astra`. Easy work and interface testing: Carbon High.
- Codex out of credit: Opus 5.5 High approves provisionally, and the final gate still waits for Codex. Models can be changed in the configuration file.
- REJECT criteria are fixed in the plan. The lead verifies findings; the same coder repairs them; after three rounds at most, ask you.
- Stop and ask you for: plan approval, push or PR, merge or deploy, or a deadlocked gate.
- By default one heavy test suite at a time, run through `ak host gate`.

## Acceptance
- A sample item goes through the whole workflow; direct messages are recorded; the seeded bugs are caught, repaired and reviewed again.
- An empty report, a wrong format or a non-zero exit code never passes a gate; a push before approval is blocked.
- After closing and reopening a session, the item continues at the right step; `claude plugin validate --strict` passes.
- The local dashboard matches the state after every step; sharing twice, even from another session, gives the same link.

## Permission needed at the start
- Create a git repository in `agent-auto`, and use Codex and agy quota for trial reviews. Phase 6 needs a test GitHub repository that you name.
