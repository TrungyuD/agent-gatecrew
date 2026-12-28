import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, createWorktree } from '../lib/store.mjs';
import { advance, planDigest, readClarified } from '../lib/machine.mjs';
import { pendingUpdates, question, reportUpdate } from '../lib/actions.mjs';
import { externalCall, readUpdates } from '../lib/connect.mjs';
import { guard, record } from '../lib/hooks.mjs';
import { render } from '../lib/dashboard.mjs';
import { main } from '../lib/cli.mjs';
import { git, readText } from '../lib/util.mjs';

const BRIEF = '## Clarified\n- Q: Round up? -> yes, always\n- Assumed: prices stay in dollars.\n## Outcome\nx\n## Constraints\nx\n## Non-goals\nx\n## Acceptance criteria\nx\n';
const PLAN = '## Acceptance criteria\n- AC1: value is good\n## Reject criteria\nx\n## Out of scope\nx\n';
const UPDATES = '# Updates\n\n## jira PROJ-12: comment\nDone in {pr}\n## Details\nmore\n## jira PROJ-12: status In Review\n## confluence https://wiki.example/x: update\nNew text\n';
const COMMENT = 'mcp__atlassian__jira_add_comment';

function setup(t, from = { type: 'jira', key: 'PROJ-12', url: 'https://jira.example/browse/PROJ-12' }) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gatecrew-connect-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'base');
  const store = Store.init(root, { testCommand: 'true' });
  const { id } = store.create({ title: 'Round the total', from });
  const put = (name, text) => fs.writeFileSync(store.file(id, name), text);
  return {
    root, store, id, put,
    step: () => store.load(id).step,
    call: (tool_name) => guard({ cwd: root, tool_name, tool_input: {} }),
    answer(kind) {
      const asked = question(store, id, kind).ask.questions[0].question;
      record({ cwd: root, tool_name: 'AskUserQuestion', tool_response: { answers: { [asked]: 'Approve' } } });
      return asked;
    },
    // The gates have their own tests; here the item only has to stand at "deliver" with passing evidence.
    toDeliver() {
      put('brief.md', BRIEF); put('plan.md', PLAN); put('qa.md', 'PASS\n');
      store.update(id, (item) => {
        item.base = git(root, 'rev-parse', 'HEAD'); item.baseBranch = 'main';
        Object.assign(item, createWorktree(store, item));
        const [commit, qaText] = [item.base, readText(store.file(id, 'qa.md'))];
        item.tests = [{ head: commit, code: 0, at: item.createdAt }];
        item.gates = { code: { verdict: 'APPROVE', subject: commit, n: 1 }, final: { verdict: 'APPROVE', subject: commit, n: 1 } };
        item.planSubject = planDigest(store, item);
        item.qa = { verdict: 'PASS', commit, digest: digest(qaText) };
        item.step = 'deliver';
      });
    },
  };
}
const { sha: digest } = await import('../lib/util.mjs');

test('nothing is planned before questions and assumptions are written down', (t) => {
  const p = setup(t, null);
  assert.equal(p.step(), 'clarify');
  assert.throws(() => advance(p.store, p.id), /"Clarified"/);
  p.put('brief.md', '## Clarified\n\n## Outcome\nNo questions: elsewhere does not count\n');
  assert.throws(() => advance(p.store, p.id), /No questions/);
  p.put('brief.md', '## Clarified\n- Q: Round up?\n- No assumptions\n');
  assert.throws(() => advance(p.store, p.id), /without an answer/);
  p.put('brief.md', '## Clarified\n- Q: Round up? -> yes\n');
  assert.throws(() => advance(p.store, p.id), /Assumed/);
  p.put('brief.md', BRIEF); advance(p.store, p.id);
  assert.equal(p.step(), 'brainstorm');
  assert.deepEqual(readClarified(BRIEF), { questions: ['Round up? -> yes, always'], assumptions: ['prices stay in dollars'] });
  p.put('brief.md', BRIEF.replace(/## Clarified[^#]*/, ''));
  assert.throws(() => advance(p.store, p.id), /"Clarified"/, 'it cannot be dropped again');
});

test('the approval question itself names the plan and the assumptions', (t) => {
  const p = setup(t, null);
  p.put('brief.md', BRIEF); p.put('plan.md', PLAN);
  p.store.update(p.id, (item) => { item.step = 'plan-approval'; });
  assert.match(question(p.store, p.id, 'plan').ask.questions[0].question, /\.gatecrew\/items\/LOCAL-1\/plan\.md\..*prices stay in dollars/);
});

test('an item takes the key of its ticket and needs the ticket text', async (t) => {
  const p = setup(t);
  assert.equal(p.id, 'PROJ-12');
  p.put('brief.md', BRIEF);
  assert.throws(() => advance(p.store, p.id), /comes from jira/);
  p.put('source.md', 'text'); advance(p.store, p.id);
  assert.throws(() => p.store.create({ title: 'x', from: { type: 'jira', key: 'PROJ-12' } }), /already exists/);
  assert.throws(() => p.store.create({ title: 'x', from: { type: 'jira', key: '../x' } }), /Not a ticket key/);
  assert.throws(() => p.store.create({ title: 'x', from: { type: 'jira', key: 'LOCAL-9' } }), /Not a ticket key/);
  assert.throws(() => p.store.create({ title: 'x', from: { type: 'notion', url: 'javascript:1' } }), /web address/);
  assert.equal(p.store.create({ title: 'x', from: { type: 'notion', url: 'https://notion.example/x' } }).id, 'LOCAL-1');
  const lines = [];
  await main(['new', 'From Linear', '--from', 'linear', '--ticket', 'ENG2-7'], { cwd: p.root, print: (line) => lines.push(line) });
  assert.match(lines.join('\n'), /^ENG2-7 {2}From Linear/);
  await assert.rejects(main(['new', 'x', '--ticket', 'ENG-8'], { cwd: p.root, print() {} }), /--from/);
});

test('calls that write are told from calls that read', () => {
  const kind = (name) => { const call = externalCall(name); return call && `${call.services.join('+')} ${call.write ? 'write' : 'read'}`; };
  for (const [name, want] of Object.entries({
    mcp__atlassian__jira_add_comment: 'jira write', mcp__atlassian__jira_transition_issue: 'jira write', mcp__atlassian__jira_batch_create_issues: 'jira write',
    mcp__atlassian__jira_get_issue: 'jira read', mcp__atlassian__jira_get_link_types: 'jira read', mcp__atlassian__jira_batch_get_changelogs: 'jira read',
    mcp__atlassian__confluence_update_page: 'confluence write', mcp__atlassian__confluence_search: 'confluence read',
    mcp__claude_ai_Atlassian_Rovo__addCommentToJiraIssue: 'jira write', mcp__claude_ai_Atlassian_Rovo__getJiraIssue: 'jira read', mcp__claude_ai_Atlassian_Rovo__fetch: 'jira+confluence read',
    'mcp__notion__notion-update-page': 'notion write', 'mcp__notion__notion-fetch': 'notion read', mcp__linear__save_comment: 'linear write', mcp__linear__list_issues: 'linear read',
    mcp__slack__slack_send_message: 'slack write', mcp__claude_ai_Google_Drive__trash_file: 'gdrive write', mcp__plugin_github_github__merge_pull_request: 'github write',
    'mcp__claude-artifacts__publish_files': null, Bash: null,
  })) assert.equal(kind(name), want, name);
});

test('updates.md is read as written, and nothing in it is dropped silently', () => {
  assert.deepEqual(readUpdates(UPDATES).map((u) => [u.n, u.service, u.target, u.action, u.text]), [
    [1, 'jira', 'PROJ-12', 'comment', 'Done in {pr}\n## Details\nmore'], [2, 'jira', 'PROJ-12', 'status In Review', ''], [3, 'confluence', 'https://wiki.example/x', 'update', 'New text'],
  ]);
  assert.throws(() => readUpdates('please comment on the ticket'), /must start with a heading/);
  assert.deepEqual(readUpdates(''), []);
});

test('trackers and wikis are written only after approval, only as approved, and each result is kept', (t) => {
  const p = setup(t);
  assert.match(p.call(COMMENT), /updates\.md/);
  assert.equal(p.call('mcp__atlassian__jira_get_issue'), null);
  p.toDeliver();
  p.put('updates.md', UPDATES);
  assert.throws(() => question(p.store, p.id, 'finish'), /no pull request/);
  const text = UPDATES.replace('Done in {pr}', 'Done locally').replace(/## confluence[^]*/, '');
  p.put('updates.md', text);
  assert.match(p.answer('finish'), /jira PROJ-12: comment "Done locally/, 'the question shows what will be written');
  p.put('updates.md', text.replace('Done locally', 'Something else'));
  assert.throws(() => advance(p.store, p.id), /gatecrew deliver/, 'an edit after the approval cancels it');
  p.put('updates.md', text); advance(p.store, p.id);
  assert.equal(p.step(), 'sync');
  p.put('updates.md', 'changed later');
  assert.match(pendingUpdates(p.store, p.id)[0].text, /^Done locally/);
  assert.equal(p.call(COMMENT), null);
  assert.match(p.call('mcp__atlassian__confluence_update_page'), /confluence/, 'a Jira approval does not open the wiki');
  assert.throws(() => advance(p.store, p.id), /Not reported yet/);
  record({ cwd: p.root, tool_name: COMMENT, tool_input: {} });
  assert.equal(reportUpdate(p.store, p.id, '1', { url: 'https://jira.example/c/1' }).result.seen, true);
  assert.throws(() => reportUpdate(p.store, p.id, '1', {}), /already/);
  assert.equal(reportUpdate(p.store, p.id, '2', {}).result.seen, false, 'one call does not vouch for two updates');
  assert.ok(p.call(COMMENT), 'no more writes once all are made');
  assert.match(render(p.store), /not seen by the hook/);
  assert.ok(!render(p.store, { shared: true }).includes('jira.example'));
  advance(p.store, p.id);
  assert.equal(p.step(), 'done');
});

test('a failed update is kept as failed and can be tried again', (t) => {
  const p = setup(t); p.toDeliver();
  p.put('updates.md', '## slack #team: message\nShipped\n');
  p.answer('finish'); advance(p.store, p.id);
  reportUpdate(p.store, p.id, 1, { failed: 'no access' });
  assert.equal(p.call('mcp__slack__slack_send_message'), null);
  advance(p.store, p.id);
  assert.match(p.store.load(p.id).history.at(-1).note, /updates not made: slack #team/);
});

test('the guard on outside writes can be turned off, and leaves projects without an open item alone', (t) => {
  const p = setup(t);
  assert.equal(guard({ cwd: os.tmpdir(), tool_name: COMMENT, tool_input: {} }), null);
  const file = path.join(p.store.dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(readText(file)), connectors: { guardWrites: false } }));
  assert.equal(p.call(COMMENT), null);
});
