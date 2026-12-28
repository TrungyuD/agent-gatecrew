---
name: status
description: Show where Gatecrew items stand and open the local dashboard. Use when the user asks about Gatecrew progress.
argument-hint: "[item id]"
---

# Status

1. Run `gatecrew status $ARGUMENTS` and `gatecrew dashboard`.
2. Report in the user's language: what waits for them first, then each open item with its step and last gate result. A review counts as finished only if `gatecrew` recorded a verdict.
3. Give the dashboard path. It is a local file that refreshes itself; open it in the browser only if the user asks.
