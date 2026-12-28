# Gatecrew

A Claude Code plugin that takes one piece of work from a request or ticket to a pull request. A lead coordinates, the agents message each other directly, and the important gates are reviewed by Codex or Antigravity (`agy`).

The `gatecrew` command keeps the state in files and lets a step pass only when there is evidence. You can close a session, open a new one, and continue from the same step.

## Install

You need Node 20 or newer, `git`, `codex`, `agy`, and `gh` if you use GitHub.

1. In Claude Code, add the marketplace and install:
   ```
   /plugin marketplace add TrungyuD/agent-gatecrew
   /plugin install gatecrew@gatecrew
   ```
   To try it for one session from a clone: `claude --plugin-dir /path/to/agent-gatecrew`.
2. Turn on Agent Teams in `~/.claude/settings.json`; without it the agents may be unable to message each other. Skip this step if you start Claude Code with `orca claude-teams` (see below).
   ```json
   { "env": { "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS": "1" } }
   ```
3. Open the project you want to work on and run `/gatecrew:init`.

## Everyday use

| Command | What it does |
|---|---|
| `/gatecrew:run <request>` | Start a new item |
| `/gatecrew:run PROJ-12` | Start from a ticket in Jira, Linear or another connected tracker; a wiki link works too |
| `/gatecrew:run --issue 12` | Start from a GitHub issue |
| `/gatecrew:connect` | Set up tickets, wiki and chat |
| `/gatecrew:status` | Show progress and the dashboard path |
| `/gatecrew:resume [id]` | Continue after closing a session |
| `/gatecrew:share` | Publish the dashboard to the project's single artifact link |

## Watch the crew in Orca (recommended)

[Orca](https://orca.dev/download) is a free, open-source desktop app for running coding agents on macOS, Windows and Linux. On a Mac with Homebrew: `brew install --cask stablyai/orca/orca`.

In an Orca terminal, open your project and run:

```
orca claude-teams
```

This starts Claude Code with Agent Teams on, and each agent opens in its own pane beside the lead. Then use `/gatecrew:run` as usual; you only need to talk to the lead. Tried with Orca 1.4.323: the lead, coder and tester opened as three panes, and the coder and tester messaged each other. One small sample item has gone through the whole workflow this way, with version 0.1.0 and Carbon as the reviewer at every gate.

## Workflow

**Clarify** → Brainstorm → Plan → Plan gate → **You approve** → Code → Test → Code gate ⇄ Fix → QA → Final gate → **You approve the push, PR and updates** → Sync → Done.

- Clarify comes first: the lead reads the ticket and the code, then asks only what changes the result. What it asked and what it assumed must be in the brief, or the item does not move on. The assumptions are repeated in the question that approves the plan.
- After three refusals in a row, the work stops and asks you.
- Changing the plan after approval cancels that approval. A new commit does the same to earlier tests and reviews.
- Merging and deploying are always yours.

## Tickets, wiki and chat

Gatecrew uses the MCP servers you already connected to Claude Code. It stores no address, login or token. `/gatecrew:connect` checks what you have and helps with the rest. It knows Jira, Confluence, Notion, Linear, GitHub, GitLab, Asana, Trello, ClickUp, Monday, Slack, Teams, Google Drive, Sentry and Figma by name.

1. **In:** `/gatecrew:run PROJ-12` reads the ticket and the pages it links to. The item and its branch carry the ticket key.
2. **Out:** the lead writes planned comments, status changes, page edits and messages to `updates.md`. You see them in the same question that approves the push.
3. **Sync:** after the delivery the lead makes exactly those updates and reports each one. The dashboard shows which were made, failed, or were reported without a matching call.

While an item is open, a hook refuses other writes to these services. To turn that off, set `connectors.guardWrites` to `false` in `.gatecrew/config.json`. The hook goes by tool names, checks the service and not the text sent, and does not see calls made outside MCP.

## Reviewers

| Gate | Default |
|---|---|
| Plan, high-risk code, final gate | Codex `gpt-6.3-astra` |
| Ordinary code, interface testing | Carbon High through `agy` |
| Codex out of quota at the plan or code gate | Opus 5.5 High through `agy`, as a provisional approval only |

The final gate does not accept a provisional approval: if Codex is out of quota, the work waits there. Reviewers, models and timeouts can be changed in `.gatecrew/config.json`.

A result counts only when the CLI exits with 0, the report is not empty, and its first line is exactly `APPROVE` or `REJECT`. The reviewer works in a temporary checkout, and its result is thrown away if it changes or adds files there (except files that git ignores). Codex runs in a read-only sandbox. `agy` does not, so in theory it can still write outside the temporary checkout.

## Tests and E2E

- `gatecrew test` runs the test suite itself and reads the exit code. A timeout is a failure.
- To turn on E2E: `gatecrew init --e2e 'npx playwright test --reporter=junit --output="$E2E_OUT/artifacts"'`. Any tool that writes JUnit XML to `$E2E_JUNIT` works.
- In the plan, `- AC1 [e2e]: ...` is new behaviour and `- AC2 [e2e-keep]: ...` is existing behaviour that must survive. Each scenario carries the criterion in its name: `[AC1] customer can pay`.
- `gatecrew e2e` runs the scenarios on the new code, then on the old code, and decides by itself: every criterion must pass, and an `[e2e]` scenario must fail on the old code. An `[e2e-keep]` scenario must pass on both. If none of them passes on the old code, the old app may not have started, and the run has no result.
- On the old code, each new scenario fails only when its time is up. Set `e2e.oldCommand` in `config.json` (the same command plus `--timeout=10000`) to make that run faster.
- The result table, screenshots and traces are in `.gatecrew/items/<id>/e2e/`; the dashboard links to the screenshots.
- QA explores the interface with `agent-browser` when it is installed, otherwise with Playwright. It opens its own browser session and does not use your Chrome. A defect found this way must be rewritten as a scenario; exploring alone never passes a gate.
- QA must break the code on purpose in a scratch copy and record which test caught it. Put checks you always want in `.gatecrew/qa-checklist.md`. The tool can only check that QA wrote this line; it cannot prove that QA did the work.

## Use with AgentKit

The plugin's agents are the frame: which files they write, what they may do, and how they message each other. The method comes from ak skills when they are installed: planner `ak-plan`, researcher `ak-research`, coder `ak-cook`, tester `ak-test` and `ak-web-testing`, debugger `ak-debug`, reviewer `ak-code-review`, qa `ak-scenario` and `ak-agent-browser`. The plugin also works without ak. Change the skill for each role under `skills` in `.gatecrew/config.json`; `gatecrew doctor` shows which skills are available. Where the two disagree, Gatecrew's rules win.

## Data and limits

- Everything lives in the project's `.gatecrew/` folder and stays out of git. The dashboard is `.gatecrew/dashboard.html`, for viewing only.
- During a review, code and plan content is sent to the reviewer's provider (OpenAI for Codex, Google for `agy`). The text read from a ticket or wiki stays in `source.md` and is not sent, but the brief written from it is.
- The shared page has no agent messages and no review content. Paths in titles are filtered as well as possible, so preview the page before publishing. It does show the project name, item titles, gate and test results, model names and PR links.
- Hooks block `git push`, `gh pr create`, `gh pr merge` and agents approving their own work while an item is open. This guards against mistakes and is not a security layer: an agent that tries can get around it.
- If the question box is not available, the lead gives you a `gatecrew approve <id> <kind> <code>` command to type after `!`. The code belongs to exactly what you just saw; if that changes, the code stops working. The history records whether you approved by question or by command.
- An unfinished item keeps blocking agents from pushing. To abandon one, ask the lead to run `gatecrew ask <id> drop`.

## Not tried for real yet

- Publishing the dashboard to an artifact has not been tried.
- Tickets and wiki pages have only been read from a stand-in MCP server, not from a real Jira or Confluence. Writing updates back has only been covered by automated tests.
- The Opus fallback was called but never returned a review, because it was out of quota.
- Starting from a GitHub issue has only been tested with a fake `gh`.
- End-to-end tests have only been tried in Chromium.

## Development

`npm test` runs the tests; `claude plugin validate --strict .` checks the plugin.

## License

[MIT](LICENSE)
