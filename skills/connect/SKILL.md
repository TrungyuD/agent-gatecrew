---
name: connect
description: Connect Gatecrew to the user's ticket tracker, wiki and chat through MCP servers such as Jira, Confluence, Notion, Linear or Slack. Use when the user wants items to start from tickets, or tickets and pages updated after delivery.
argument-hint: "[service]"
---

# Connect tickets, wiki and chat

Gatecrew has no login of its own. It uses the MCP servers that Claude Code already has, so access and permissions stay with those servers.

1. If the project has no `.gatecrew/config.json`, follow the `init` skill first.
2. Look at the tools you have, deferred ones included (search them by service name). A server named after the vendor, such as `atlassian`, usually holds both Jira and Confluence. Services Gatecrew knows by name: jira, confluence, notion, linear, github, gitlab, asana, trello, clickup, monday, slack, teams, gdrive, sentry, figma.
3. For each service the user wants and has, make one harmless read, such as who am I or a list of one entry, and say whether it answered. Do not print private content.
4. For a missing service, give the user the command to run themselves, then `/mcp` to sign in. Never ask for a token in the chat.
   - Notion: `claude mcp add --transport http notion https://mcp.notion.com/mcp`
   - Linear: `claude mcp add --transport http linear-server https://mcp.linear.app/mcp`
   - Sentry: `claude mcp add --transport http sentry https://mcp.sentry.dev/mcp`
   - Jira and Confluence, Slack, others: a connector in the user's claude.ai settings, or the address on the vendor's own MCP page. Look it up; do not guess an address.
5. Ask which service holds the tickets, which hold the documents, and whether to announce finished work anywhere. Write it to `connectors` in `.gatecrew/config.json`: `{ "tickets": "jira", "docs": ["confluence"], "notify": ["slack"], "guardWrites": true }`. Leave `guardWrites` on unless the user asks otherwise.
6. Report what works, and show how to start: `/gatecrew:run PROJ-12`.
