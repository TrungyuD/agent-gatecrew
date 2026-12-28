---
name: init
description: Set up Gatecrew in a project - test command, reviewers and tool checks. Use before the first item, or to change its settings.
---

# Set up a project

1. Find the project's real test command in its manifest, CI or README. Ask only if there are several equal candidates.
2. Run `gatecrew init --test "<command>"`, then `gatecrew doctor`.
3. Look for browser or API scenarios (Playwright, Cypress, an `e2e` folder). If there are any, set the command: `gatecrew init --e2e 'npx playwright test --reporter=junit --output="$E2E_OUT/artifacts"'`. Any tool works that writes JUnit XML to `$E2E_JUNIT` and uses criterion ids in its titles; Playwright finds that file by itself. The project's config should start the app (`webServer`). If a project with a user interface has none, propose it and add it only when the user agrees. In `e2e`, `paths` lists the scenario files; `oldCommand` is the command for the old code, for Playwright the same with ` --timeout=10000`, because each new scenario waits there until its time is up; and `setup` is a command that prepares a checkout of the old code, needed only when a new dependency is missing there.
4. `skills` names a method skill for each role, by default those of AgentKit; `doctor` prints which are installed. The user can name any other skill, or null.
5. If you have MCP tools for a ticket tracker, wiki or chat, say so and offer `/gatecrew:connect`.
6. Offer `.gatecrew/qa-checklist.md` for checks the user always wants done.
7. Report what is missing. Agent teams are switched on by the user, with `"env": {"CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS": "1"}` in their Claude Code settings; do not edit those settings yourself.
8. Settings are in `.gatecrew/config.json`: `routes` picks the reviewer for each gate, `reviewers` holds models and time limits, `maxRounds` the number of refusals before the user decides. Change them only when the user asks. Running init again keeps them.

State stays out of git through the repository's local exclude file.
