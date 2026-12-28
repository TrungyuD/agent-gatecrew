---
name: share
description: Push the Gatecrew dashboard to this project's one claude.ai artifact link. Only when the user explicitly asks to share or update that link.
disable-model-invocation: true
---

# Share the dashboard

A project has exactly one artifact link. Every share updates it.

1. Run `gatecrew share-file`. It writes a page without agent messages or review text, and prints `file` and `link`. The page does carry the project name, item ids, item titles, step history, gate and test results, reviewer model names and pull request links.
2. If `link` exists, call `get_artifact` with its slug and note who can read it. If the artifact is gone, deleted or not editable, stop and ask the user. Do not create another one.
3. Tell the user what the page shows, who can already read the link, and the file path so they can open it. Ask with AskUserQuestion whether to publish exactly this page. Stop unless they agree.
4. Run `gatecrew share-begin`, then publish that same `file`, which never changes, as `index.html` with the `publish_files` tool of the claude-artifacts server:
   - It answers `create`: create the artifact without a slug, with the page's title and the icon `dashboard`, then at once run `gatecrew share-link --slug <slug> --url <url>`. If nothing was created, run `gatecrew share-cancel`.
   - It answers `update`: call `get_artifact` again. If more people can read it than you told the user, ask again. Republish with that slug, `base_version`, and `shared_live` when the read value is users, org or public.
5. Give the user the link. A new artifact is private; only they can share it, on claude.ai.
