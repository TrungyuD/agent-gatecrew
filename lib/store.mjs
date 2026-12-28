import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail, git, now, readText, run, withLock, writeAtomic, writeJson } from './util.mjs';

export const DIR = '.gatecrew';
export const DEFAULTS = {
  testCommand: null,
  heavyPrefix: ['ak', 'host', 'gate', '--'],
  testTimeoutMinutes: 45,
  maxRounds: 3,
  baseBranch: null,
  remote: 'origin',
  // Optional "owner/name" on github.com, or "host/owner/name": delivery stops if the remote pushes anywhere else.
  repo: null,
  // Browser or API scenarios. "paths" are the scenario files laid over the old code; "setup" prepares that checkout if needed.
  // "oldCommand" runs there instead of "command", normally the same with a shorter wait: new scenarios are meant to fail there.
  e2e: { command: null, oldCommand: null, setup: null, paths: ['e2e', 'tests/e2e', 'playwright.config.*'], timeoutMinutes: 30 },
  // Which connected MCP services this project uses, such as tickets "jira", docs ["confluence"], notify ["slack"]. Logins stay with the MCP servers.
  // "guardWrites" stops agents from writing to them while an item is open, except for approved updates.
  connectors: { tickets: null, docs: [], notify: [], guardWrites: true },
  // How each role works, when that skill is installed. Any skill fits; null means the agent's own short method.
  skills: { planner: 'ak-plan', researcher: 'ak-research', coder: 'ak-cook', tester: 'ak-test', debugger: 'ak-debug', reviewer: 'ak-code-review', qa: 'ak-scenario', e2e: 'ak-web-testing', browser: 'ak-agent-browser' },
  reviewers: {
    codex: { cli: 'codex', model: 'gpt-6.3-astra', effort: 'high', timeoutMinutes: 45 },
    carbon: { cli: 'agy', model: 'gemini-4-carbon-high', timeoutMinutes: 30 },
    opus: { cli: 'agy', model: 'claude-opus-5-5-high', timeoutMinutes: 45 },
  },
  // "high" is the code gate of a high-risk item. The fallback only ever gives a provisional approval.
  routes: { plan: 'codex', code: 'carbon', high: 'codex', final: 'codex', ui: 'carbon' },
  fallback: 'opus',
};

export function findRoot(start = process.cwd()) {
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, DIR, 'config.json'))) return dir;
    if (dir === path.dirname(dir)) return null;
  }
}

// An SSH host may be an alias from the user's ssh config. "ssh -G" resolves it without connecting.
function sshHost(name) {
  const host = run('ssh', ['-G', '--', name]).out.match(/^hostname (\S+)$/m)?.[1] ?? name;
  return host.toLowerCase() === 'ssh.github.com' ? 'github.com' : host.toLowerCase();
}

export class Store {
  constructor(root) { this.root = root; this.dir = path.join(root, DIR); }

  static open(start) {
    const root = findRoot(start);
    if (!root) fail('No .gatecrew folder here. Run "gatecrew init" in the project first.');
    return new Store(root);
  }

  static init(cwd, { testCommand, e2eCommand } = {}) {
    const root = findRoot(cwd) ?? git(cwd, 'rev-parse', '--show-toplevel');
    const store = new Store(root);
    const file = path.join(store.dir, 'config.json');
    const current = fs.existsSync(file) ? JSON.parse(readText(file)) : {};
    writeJson(file, { ...DEFAULTS, ...current, ...(testCommand ? { testCommand } : {}), e2e: { ...DEFAULTS.e2e, ...current.e2e, ...(e2eCommand ? { command: e2eCommand } : {}) } });
    // The local exclude file keeps state out of commits without touching the project's own .gitignore.
    const exclude = path.resolve(root, git(root, 'rev-parse', '--git-path', 'info/exclude'));
    const text = readText(exclude);
    if (!text.split('\n').includes(`/${DIR}/`)) {
      const start = text && !text.endsWith('\n') ? `${text}\n` : text;
      writeAtomic(exclude, `${start}/${DIR}/\n`);
    }
    return store;
  }

  config() {
    const own = JSON.parse(readText(path.join(this.dir, 'config.json')));
    return {
      ...DEFAULTS, ...own,
      reviewers: { ...DEFAULTS.reviewers, ...own.reviewers },
      routes: { ...DEFAULTS.routes, ...own.routes },
      e2e: { ...DEFAULTS.e2e, ...own.e2e },
      skills: { ...DEFAULTS.skills, ...own.skills },
      connectors: { ...DEFAULTS.connectors, ...own.connectors },
    };
  }

  // The method skill of each role that is really there. A plugin skill ("plugin:name") cannot be looked up here.
  methods() {
    const folders = [path.join(this.root, '.claude/skills'), path.join(os.homedir(), '.claude/skills')];
    return Object.fromEntries(Object.entries(this.config().skills).filter(([, name]) => name
      && (name.includes(':') || folders.some((folder) => fs.existsSync(path.join(folder, name, 'SKILL.md'))))));
  }

  // Where a push really goes, after git's own URL rewriting, and the repository name gh accepts for -R.
  destination() {
    const { remote, repo } = this.config();
    const found = run('git', ['-C', this.root, 'remote', 'get-url', '--push', '--all', remote]);
    const urls = found.out.trim().split('\n').filter(Boolean);
    if (found.code !== 0 || !urls.length) fail(`There is no git remote "${remote}".`);
    if (urls.length > 1) fail(`Remote "${remote}" pushes to ${urls.length} places. Choose a remote with one.`);
    const match = urls[0].match(/^(?:https?:\/\/|ssh:\/\/)?(?:[^@/]+@)?([\w.-]+)(?::\d+)?[:/]\/?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
    if (!match) fail(`Remote "${remote}" is not a GitHub repository URL.`);
    const [, named, owner, name] = match;
    const repository = `${/^https?:/.test(urls[0]) ? named.toLowerCase() : sshHost(named)}/${owner}/${name}`;
    const expected = repo && (repo.split('/').length === 2 ? `github.com/${repo}` : repo);
    if (expected && expected.toLowerCase() !== repository.toLowerCase()) {
      fail(`config.json names ${expected}, but remote "${remote}" pushes to ${repository}. Nothing was sent.`);
    }
    // Always with the host, so neither the user nor gh has to guess it.
    return { url: urls[0], repo: repository };
  }

  itemDir(id) {
    if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(id ?? '')) fail(`Not an item id: ${id ?? '(none)'}`);
    return path.join(this.dir, 'items', id);
  }
  file(id, name) { return path.join(this.itemDir(id), name); }

  ids() {
    const dir = path.join(this.dir, 'items');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((name) => fs.existsSync(path.join(dir, name, 'state.json')))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  }

  load(id) {
    const text = readText(this.file(id, 'state.json'));
    return text ? JSON.parse(text) : fail(`Unknown item ${id}.`);
  }

  // Every state change goes through here, so there is one writer at a time.
  update(id, change) {
    this.load(id);
    return withLock(this.file(id, 'state.lock'), () => {
      const item = this.load(id);
      change(item);
      item.updatedAt = now();
      writeJson(this.file(id, 'state.json'), item);
      return item;
    });
  }

  create({ title, risk = 'normal', issue = null, from = null }) {
    if (!title?.trim()) fail('A title is required.');
    if (!['normal', 'high'].includes(risk)) fail('Risk is "normal" or "high".');
    if (from) {
      if (!/^[a-z][a-z0-9-]*$/.test(from.type ?? '') || ['local', 'github'].includes(from.type)) fail('Give the service with --from, such as jira, linear, confluence or notion.');
      if (!from.key && !from.url) fail('Give --ticket PROJ-12, or --url for a page.');
      if (from.key && !/^(?!LOCAL-|ISSUE-)[A-Z][A-Z0-9_]*-\d+$/.test(from.key)) fail(`Not a ticket key: ${from.key}. For another kind of page use --url.`);
      if (from.url && !/^https?:\/\//.test(from.url)) fail('--url must be a web address.');
    }
    return withLock(path.join(this.dir, 'create.lock'), () => {
      const local = this.ids().filter((id) => id.startsWith('LOCAL-')).map((id) => Number(id.split('-')[1]));
      const id = issue ? `ISSUE-${issue.number}` : from?.key ?? `LOCAL-${Math.max(0, ...local) + 1}`;
      if (this.ids().includes(id)) fail(`${id} already exists. Use "gatecrew resume ${id}".`);
      const item = {
        id,
        title: title.trim(),
        risk,
        source: issue ? { type: 'github', number: issue.number, url: issue.url } : from ? { type: from.type, key: from.key ?? null, url: from.url ?? null } : { type: 'local' },
        step: 'clarify',
        gates: {}, rounds: {}, tests: [], qa: null, planSubject: null,
        blocked: null, running: null,
        worktree: null, branch: null, base: null, baseBranch: null,
        createdAt: now(), updatedAt: now(),
        history: [{ at: now(), to: 'clarify', note: 'created' }],
      };
      writeJson(this.file(id, 'state.json'), item);
      this.setActive(id);
      return item;
    });
  }

  open() { return this.ids().map((id) => this.load(id)).filter((item) => item.step !== 'done'); }

  active() { return readText(path.join(this.dir, 'active')).trim() || null; }
  setActive(id) { this.load(id); writeAtomic(path.join(this.dir, 'active'), `${id}\n`); }

  append(id, name, entry) {
    fs.appendFileSync(this.file(id, name), `${JSON.stringify({ at: now(), ...entry })}\n`);
  }
  lines(id, name) {
    return readText(this.file(id, name)).split('\n').filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  }
}

export const head = (item) => git(item.worktree, 'rev-parse', 'HEAD');
// Explicit options, because a user's git settings can hide untracked files.
export const changes = (dir) => git(dir, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none');
export const isClean = (item) => changes(item.worktree) === '';

// The branch the pull request will target. Planning, review and coding all start from this one commit.
export function resolveBase(store) {
  const baseBranch = store.config().baseBranch ?? git(store.root, 'rev-parse', '--abbrev-ref', 'HEAD');
  if (baseBranch === 'HEAD') fail('No branch is checked out. Set baseBranch in config.json.');
  return { baseBranch, base: git(store.root, 'rev-parse', '--verify', `refs/heads/${baseBranch}`) };
}

export function createWorktree(store, item) {
  const branch = `gatecrew/${item.id.toLowerCase()}`;
  const worktree = path.join(store.dir, 'worktrees', item.id);
  if (fs.existsSync(worktree)) fail(`${worktree} already exists but is not recorded for ${item.id}. Check it first.`);
  if (run('git', ['-C', store.root, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).code === 0) {
    fail(`Branch ${branch} already exists. Rename or remove it first.`);
  }
  git(store.root, 'worktree', 'add', '-b', branch, worktree, item.base);
  return { branch, worktree };
}
