import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { changes, head, isClean } from './store.mjs';
import { describe, readUpdates, withPr } from './connect.mjs';
import { approvalSubject, bindToVisit, deliverySnapshot, findApproval, how, isDelivering, readClarified, release, requireFresh, reserve, updatesText } from './machine.mjs';
import { acquireLock, fail, git, now, readText, run, sha, withLock, writeAtomic, writeJson } from './util.mjs';

const onPath = (name) => run('/bin/sh', ['-c', 'command -v "$1"', 'sh', name]).code === 0;

export const heavyPrefix = (config) => (config.heavyPrefix?.length && onPath(config.heavyPrefix[0]) ? config.heavyPrefix : []);
// One suite at a time on this machine, across projects.
export const testLock = () => acquireLock(path.join(os.tmpdir(), 'gatecrew-test.lock'), { waitMs: 30 * 60000, stepMs: 1000 });

// The tool runs the tests and reads the exit code itself; an agent's claim is not evidence.
export function runTests(store, id) {
  const config = store.config();
  if (!config.testCommand) fail('config.json has no testCommand.');
  const [command, ...args] = [...heavyPrefix(config), '/bin/sh', '-c', config.testCommand];
  const unlock = testLock();
  try {
    // Read after the wait: the item may have moved on meanwhile.
    let commit;
    const { item, token } = reserve(store, id, { kind: 'test' }, (current) => {
      if (current.step !== 'test') fail(`${id} is at step ${current.step}; tests are recorded at step test. After a new commit "gatecrew advance ${id}" leads back there.`);
      requireFresh(store, current);
      if (!isClean(current)) fail(`Uncommitted files in ${current.worktree}. The run would not be about a commit.`);
      commit = head(current);
      current.tests = current.tests.filter((entry) => entry.head !== commit);
    });
    const startedAt = Date.now();
    const result = run(command, args, { cwd: item.worktree, timeout: config.testTimeoutMinutes * 60000 });
    writeAtomic(store.file(id, 'test-last.log'), `$ ${config.testCommand}\ncommit ${commit}\nexit ${result.code}\n\n${result.out}\n${result.err}`);
    let changed = false;
    store.update(id, (current) => {
      if (!release(current, token)) { changed = true; return; }
      changed = head(current) !== commit || !isClean(current);
      if (!changed) current.tests.push({ at: now(), head: commit, code: result.code, seconds: Math.round((Date.now() - startedAt) / 1000) });
    });
    if (changed) fail(`The work tree changed during the test run, so the result does not count. Check "git status" in ${item.worktree}.`);
    return { ...result, log: store.file(id, 'test-last.log') };
  } finally { unlock(); }
}

// The dialog may be all the user sees, so the question itself says what is approved and where to read it.
const short = (text, max) => (text.length > max ? `${text.slice(0, max)}...` : text);
const where = (store, item, name) => path.relative(store.root, store.file(item.id, name));
const updatesNote = (store, item, text) => (text ? ` Then, outside this project: ${short(readUpdates(text).map((u) => `${describe([u])}${u.text ? ` "${u.text.replace(/\s+/g, ' ')}"` : ''}`).join('; '), 700)} (full text: ${where(store, item, 'updates.md')}).` : '');
// One snapshot gives the text the user sees and the digest the answer is bound to.
const QUESTIONS = {
  plan: (store, item) => {
    const { assumptions } = readClarified(readText(store.file(item.id, 'brief.md')));
    return {
      text: `Approve the plan of ${item.id} (${short(item.title, 80)}) and start coding? Read it in ${where(store, item, 'plan.md')}.${assumptions.length ? ` Assumed without asking you: ${short(assumptions.join('; '), 500)}` : ''}`,
      show: readText(store.file(item.id, 'plan.md')),
    };
  },
  continue: (store, item) => ({ text: `${item.id}: ${item.blocked.key} was refused ${item.blocked.rounds} times. Allow more rounds?`, show: item.blocked.reason }),
  deliver: (store, item) => {
    const s = deliverySnapshot(store, item);
    return {
      text: `Push branch ${s.branch} (${s.commit.slice(0, 8)}) to ${s.repo} and open the pull request "${s.title}" into ${s.base}? Text: ${where(store, item, 'pr.md')}.${updatesNote(store, item, s.updates)}`,
      show: `Repository: ${s.repo}\nBranch: ${s.branch} -> ${s.base}\nCommit: ${s.commit}\n\n${s.title}\n\n${s.body}${s.updates ? `\n\nAfter the delivery ({pr} becomes the link):\n\n${s.updates}` : ''}`,
      subject: bindToVisit(item, 'deliver', s.digest),
    };
  },
  finish: (store, item) => {
    const updates = updatesText(store, item);
    return {
      text: `Finish ${item.id} and keep the result on the local branch ${item.branch}, without a push?${updatesNote(store, item, updates)}`,
      show: `Commit: ${head(item)}${updates ? `\n\n${updates}` : ''}`,
      subject: bindToVisit(item, 'finish', sha(JSON.stringify([head(item), updates]))),
    };
  },
  drop: (store, item) => ({ text: `Abandon ${item.id} (${item.title})? Its files and branch are kept.`, show: '' }),
};
export const YES = 'Approve';
export const NO = 'Not yet';

// The request is stored, so only the answer to exactly this question counts, and only once.
export function question(store, id, kind) {
  const item = store.load(id);
  if (isDelivering(item)) fail(`${id} is being delivered. Wait for it to end.`);
  const current = approvalSubject(store, item, kind);
  const asked = QUESTIONS[kind](store, item);
  const subject = asked.subject ?? current;
  // Text and digest must describe the same version, also when a file is saved at this very moment.
  if (approvalSubject(store, item, kind) !== current || subject !== current) fail('The files changed while the question was made. Ask again.');
  const nonce = crypto.randomBytes(8).toString('hex');
  const text = `${asked.text} [gc:${id}:${nonce}]`;
  writeJson(store.file(id, `ask-${kind}.json`), { kind, subject, nonce, question: text, at: now() });
  return {
    show: asked.show,
    ask: { questions: [{
      question: text,
      header: 'Approval',
      multiSelect: false,
      options: [
        { label: YES, description: 'Allow exactly the action above, for the current version.' },
        { label: NO, description: 'Stop here; you can add what should change.' },
      ],
    }] },
    byHand: `gatecrew approve ${id} ${kind} ${nonce}`,
  };
}
const MARKER = /\[gc:([A-Z][A-Z0-9_]*-\d+):([0-9a-f]{16})\]/;
// Records a decision under the item lock, where a delivery also checks and reserves, so the two cannot cross.
// Uses the request up. Returns the reason when the decision does not count.
function decide(store, asked, id, decision) {
  let reason = null;
  store.update(id, (item) => {
    if (isDelivering(item)) { reason = 'a delivery is running'; return; }
    fs.rmSync(store.file(id, `ask-${asked.kind}.json`), { force: true });
    let subject = null;
    try { subject = approvalSubject(store, item, asked.kind); } catch { /* the step moved on */ }
    if (subject !== asked.subject) { reason = 'the item changed after the question was made'; return; }
    store.append(id, 'approvals.jsonl', { kind: asked.kind, subject, ...decision });
  });
  return reason;
}
// Returns null for unrelated questions, else what became of the answer.
export function recordAnswer(store, text, answer) {
  const match = text.match(MARKER);
  if (!match || !store.ids().includes(match[1])) return null;
  const id = match[1];
  for (const name of fs.readdirSync(store.itemDir(id)).filter((n) => /^ask-\w+\.json$/.test(n))) {
    const asked = JSON.parse(readText(store.file(id, name)));
    if (asked.nonce !== match[2]) continue;
    if (asked.question !== text) return { recorded: false, reason: 'the question was reworded' };
    // Only the exact option approves. Free text is a request, never a yes.
    const reason = decide(store, asked, id, { approved: answer === YES, via: 'question', answer });
    return reason ? { recorded: false, reason } : { recorded: true };
  }
  return { recorded: false, reason: 'the question is not the current one, or was answered already' };
}
// The code comes from "gatecrew ask", so the command approves what was shown and not whatever is there by now.
export function approveByCommand(store, id, kind, code) {
  approvalSubject(store, store.load(id), kind);
  const asked = JSON.parse(readText(store.file(id, `ask-${kind}.json`)) || 'null');
  if (!asked || asked.nonce !== code) fail(`Run "gatecrew ask ${id} ${kind}", read what it shows, then use the exact command it prints under byHand.`);
  const reason = decide(store, asked, id, { approved: true, via: 'command' });
  if (reason) fail(`Not recorded: ${reason}. Run "gatecrew ask ${id} ${kind}" again.`);
}

export function loadIssue(store, number) {
  if (!/^\d+$/.test(number ?? '')) fail('Give the issue number.');
  const { repo } = store.destination();
  const result = run('gh', ['issue', 'view', number, '-R', repo, '--json', 'number,title,body,url,state'], { cwd: store.root });
  if (result.code !== 0) fail(`gh could not read issue ${number}: ${result.err.trim()}`);
  return JSON.parse(result.out);
}

const sameText = (a, b) => (a ?? '').replace(/\r\n/g, '\n').trim() === (b ?? '').replace(/\r\n/g, '\n').trim();

// The user's git settings must not add tags or submodules to what was approved.
const PUSH_ONLY = ['--no-follow-tags', '--no-recurse-submodules'];
// Git may rewrite a URL given on the command line (url.*.insteadOf, pushInsteadOf). A remote that exists only
// for these commands, with the approved URL as explicit pushurl, avoids most of that; the rest is refused.
function pinnedRemote(worktree, url) {
  const rules = run('git', ['-C', worktree, 'config', '--null', '--get-regexp', '^url\\..*\\.insteadof$']).out.split('\0').filter(Boolean);
  for (const rule of rules) {
    const [key, prefix = ''] = rule.split(/\n(.*)/s);
    const target = key.slice('url.'.length, -'.insteadof'.length);
    if (url.startsWith(prefix) && target !== prefix) fail(`The git setting ${key} would rewrite the approved address to another one. Nothing was pushed.`);
  }
  // A new name each time, so settings of an existing remote cannot join in.
  const name = `gatecrew-${crypto.randomBytes(8).toString('hex')}`;
  return { name, options: ['-c', `remote.${name}.url=${url}`, '-c', `remote.${name}.pushurl=${url}`] };
}
const PR_FIELDS = 'url,title,body,baseRefName,headRefName,headRefOid,isCrossRepository,state';
const samePr = (pr, s) => pr.headRefName === s.branch && !pr.isCrossRepository && pr.baseRefName === s.base && sameText(pr.title, s.title) && sameText(pr.body, s.body);
function askGh(args, options, what) {
  const result = run('gh', args, options);
  if (result.code !== 0) fail(`gh could not ${what}: ${result.err.trim()}`);
  return result.out;
}

export function deliver(store, id, { dryRun = false, waitMs = 2000 } = {}) {
  const prepare = (item) => {
    if (item.step !== 'deliver') fail(`${id} is at step ${item.step}, not deliver.`);
    if (!isClean(item)) fail(`Uncommitted files in ${item.worktree}.`);
    // Everything below uses this one snapshot, so what is sent is what was approved.
    const s = deliverySnapshot(store, item);
    if (s.commit !== item.gates.final.subject) fail('The commit changed after the final review.');
    return s;
  };
  const refs = (s) => `${s.commit}:refs/heads/${s.branch}`;
  const create = (s) => ['pr', 'create', '-R', s.repo, '--head', s.branch, '--base', s.base, '--title', s.title, '--body-file', '-'];
  if (dryRun) {
    const s = prepare(store.load(id));
    return { dryRun: true, commands: [`git push ${PUSH_ONLY.join(' ')} ${s.remote} ${refs(s)}`, `gh ${create(s).join(' ')}`], body: s.body };
  }

  let s;
  let approval;
  const { item, token } = reserve(store, id, { kind: 'deliver' }, (current) => {
    s = prepare(current);
    approval = findApproval(store, current, 'deliver', bindToVisit(current, 'deliver', s.digest))
      ?? fail(`The user has not approved this exact push and pull request. Run "gatecrew ask ${id} deliver".`);
  });
  let pr = null;
  try {
    const pinned = pinnedRemote(item.worktree, s.url);
    git(item.worktree, ...pinned.options, 'fetch', '--quiet', pinned.name, `refs/heads/${s.base}`);
    // The item may have been rebased onto a newer target; the reviews cover everything since item.base.
    const holdsBase = (commit) => run('git', ['-C', item.worktree, 'merge-base', '--is-ancestor', item.base, commit]).code === 0;
    if (!holdsBase('FETCH_HEAD') || !holdsBase(s.commit)) {
      fail(`The pull request would also carry commits from before this item that no gate reviewed: ${s.base} on ${s.repo} and the item's branch must both contain ${item.base.slice(0, 8)}. Nothing was pushed.`);
    }
    const open = JSON.parse(askGh(['pr', 'list', '-R', s.repo, '--head', s.branch, '--state', 'open', '--json', PR_FIELDS], { cwd: store.root }, 'list pull requests, nothing was pushed'))
      .filter((each) => !each.isCrossRepository);
    // A push would update every open pull request of this branch. A retry finds only its own.
    const other = open.find((each) => !samePr(each, s));
    if (other) fail(`${other.url} is already open from this branch with another base, title or text. Nothing was pushed. Edit or close it on GitHub, then try again.`);

    const pushed = run('git', ['-C', item.worktree, ...pinned.options, 'push', ...PUSH_ONLY, pinned.name, refs(s)]);
    if (pushed.code !== 0) fail(`Push failed: ${pushed.err.trim()}`);
    const url = open[0]?.url ?? askGh(create(s), { cwd: item.worktree, input: s.body }, 'open the pull request; the branch is pushed').trim().split('\n').at(-1);
    // GitHub may take a moment to show the new commit.
    for (let tries = 0; ; tries += 1) {
      const seen = JSON.parse(askGh(['pr', 'view', url, '-R', s.repo, '--json', PR_FIELDS], { cwd: store.root }, `read ${url} back`));
      if (samePr(seen, s) && seen.state === 'OPEN' && seen.headRefOid === s.commit) break;
      if (tries === 4) fail(`${url} does not show the approved commit and text. Check it, then run "gatecrew deliver ${id}" again.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    }
    pr = { url, head: s.commit, subject: approval.subject, at: now(), approved: how(approval) };
  } finally {
    store.update(id, (current) => { if (release(current, token) && pr) current.pr = pr; });
  }
  return { url: pr.url };
}

// --- Updates to trackers, wikis and chat ------------------------------------
const requireSync = (item) => { if (item.step !== 'sync') fail(`${item.id} is at step ${item.step}. Updates are made at step sync, after the user approved the delivery.`); };
export function pendingUpdates(store, id) {
  const item = store.load(id);
  requireSync(item);
  return item.updates.map((update) => ({ ...update, text: withPr(update.text, item.pr?.url) }));
}
// The lead makes the call, so its report is a claim. The hook saw the call or it did not, and the record says which.
export function reportUpdate(store, id, n, { url, failed } = {}) {
  if (failed !== undefined && !failed.trim()) fail('Give the reason: --failed "why".');
  if (url && !/^https?:\/\//.test(url)) fail('--url must be a web address.');
  let reported;
  store.update(id, (item) => {
    requireSync(item);
    const update = item.updates.find((each) => String(each.n) === String(n)) ?? fail(`${id} has no update ${n}.`);
    if (update.result && !update.result.failed) fail(`Update ${n} is reported already.`);
    const since = item.history.findLast((entry) => entry.to === 'sync').at;
    const calls = store.lines(id, 'external.jsonl').filter((entry) => entry.at >= since && entry.services.includes(update.service)).length;
    const used = item.updates.filter((each) => each.result?.seen && each.service === update.service).length;
    update.result = failed ? { failed: failed.trim(), at: now() } : { url: url ?? null, seen: calls > used, at: now() };
    reported = update;
  });
  return reported;
}

// --- The one artifact link of a project -------------------------------------
const linkFile = (store) => path.join(store.dir, 'artifact.json');
const pendingFile = (store) => path.join(store.dir, 'artifact-pending.json');
const readJson = (file) => (fs.existsSync(file) ? JSON.parse(readText(file)) : null);
export const artifactLink = (store) => readJson(linkFile(store));
const linkLock = (store, action) => withLock(path.join(store.dir, 'artifact.lock'), action);

// Two sessions must not both create the first artifact, so creation is reserved beforehand.
export function beginShare(store) {
  return linkLock(store, () => {
    const link = artifactLink(store);
    if (link) return { action: 'update', ...link };
    const pending = readJson(pendingFile(store));
    if (pending) fail(`A first share began at ${pending.at} and never finished. Look for its artifact with the user; then record it with "gatecrew share-link", or run "gatecrew share-cancel" if none was created.`);
    writeJson(pendingFile(store), { at: now() });
    return { action: 'create' };
  });
}
export const cancelShare = (store) => linkLock(store, () => fs.rmSync(pendingFile(store), { force: true }));
export function saveArtifactLink(store, { slug, url }) {
  if (!/^[\w-]{8,}$/.test(slug ?? '')) fail('Give --slug from the publish result.');
  if (!/^https:\/\/claude\.ai\//.test(url ?? '')) fail('Give --url, a claude.ai link.');
  return linkLock(store, () => {
    const current = artifactLink(store);
    if (current && current.slug !== slug) fail(`This project already uses ${current.url}. Republish that one; do not create another.`);
    writeJson(linkFile(store), { slug, url, sharedAt: now() });
    fs.rmSync(pendingFile(store), { force: true });
    return artifactLink(store);
  });
}

export function brief(store, id) {
  const item = store.load(id);
  return {
    item,
    files: fs.readdirSync(store.itemDir(id)).filter((name) => !name.endsWith('.lock')).map((name) => store.file(id, name)),
    methods: store.methods(),
    recentMessages: store.lines(id, 'messages.jsonl').slice(-20),
    uncommitted: item.worktree && fs.existsSync(item.worktree) ? changes(item.worktree) : null,
  };
}
