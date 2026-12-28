import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store, head } from '../lib/store.mjs';
import { advance, criteria, drop, revise } from '../lib/machine.mjs';
import { approveByCommand, beginShare, cancelShare, deliver, question, runTests, saveArtifactLink } from '../lib/actions.mjs';
import { review, uiCheck, buildCommand, judge } from '../lib/review.mjs';
import { guard, record } from '../lib/hooks.mjs';
import { render, writeShare } from '../lib/dashboard.mjs';
import { git, readText, withLock, writeJson } from '../lib/util.mjs';

const HOOK = fileURLToPath(new URL('../hooks/run.mjs', import.meta.url));

// Stand-ins for the external CLIs: they obey a script file instead of calling a model.
const FAKE = `#!/usr/bin/env node
const fs=require('fs');const path=require('path');
const a=process.argv.slice(2);const file=path.join(__dirname,path.basename(process.argv[1])+'.json');
const plan=JSON.parse(fs.readFileSync(file,'utf8'));const step=plan.shift();fs.writeFileSync(file,JSON.stringify(plan));
fs.appendFileSync(path.join(__dirname,'calls.jsonl'),JSON.stringify({cli:path.basename(process.argv[1]),a})+'\\n');
if(step.hang)setInterval(()=>{},1000);else{
if(step.touch)fs.writeFileSync('touched.txt','x');
if(step.err)process.stderr.write(step.err);
const o=a.indexOf('-o');if(step.report!==undefined){if(o>=0)fs.writeFileSync(a[o+1],step.report);else process.stdout.write(step.report);}
process.exit(step.code||0);}
`;

function setup(t, { risk } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gatecrew-test-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  const bin = path.join(base, 'bin');
  fs.mkdirSync(root);
  fs.mkdirSync(bin);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(root, 'value.txt'), 'good\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'base');
  for (const name of ['codex', 'agy']) fs.writeFileSync(path.join(bin, name), FAKE, { mode: 0o755 });
  const store = Store.init(root, { testCommand: 'grep -q good value.txt' });
  const file = path.join(store.dir, 'config.json');
  const config = JSON.parse(readText(file));
  config.heavyPrefix = [];
  for (const reviewer of Object.values(config.reviewers)) reviewer.bin = path.join(bin, reviewer.cli);
  writeJson(file, config);
  const id = store.create({ title: 'Change the value', risk }).id;
  return {
    base, root, bin, store, id,
    put: (name, text) => { fs.mkdirSync(path.dirname(store.file(id, name)), { recursive: true }); fs.writeFileSync(store.file(id, name), text); },
    script: (cli, ...steps) => writeJson(path.join(bin, `${cli}.json`), steps),
    calls: () => readText(path.join(bin, 'calls.jsonl')).split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    step: () => store.load(id).step,
    commit(text, name = 'value.txt') {
      const { worktree } = store.load(id);
      fs.writeFileSync(path.join(worktree, name), text);
      git(worktree, 'add', name);
      git(worktree, 'commit', '-qm', 'change');
      return head(store.load(id));
    },
    byHand: (kind, item = id) => approveByCommand(store, item, kind, question(store, item, kind).byHand.split(' ').at(-1)),
    answer(kind, answer = 'Approve') {
      const asked = question(store, id, kind).ask.questions[0].question;
      record({ cwd: root, tool_name: 'AskUserQuestion', tool_response: { answers: { [asked]: answer } } });
    },
  };
}
// gh is a small stand-in with one pull request in a file; the push itself is real, into a local bare repository.
function github(t, p) {
  const remote = path.join(p.base, 'remote.git');
  const ghState = path.join(p.base, 'gh');
  fs.mkdirSync(ghState);
  git(p.root, 'init', '-q', '--bare', remote);
  git(p.root, 'push', '-q', remote, 'main');
  git(p.root, 'remote', 'add', 'origin', 'git@github.com:team/project.git');
  const ssh = path.join(p.bin, 'fake-ssh');
  fs.writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\nexec sh -c "$(printf '%s' "$last" | sed "s#'team/project.git'#'${remote}'#")"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(p.bin, 'gh'), `#!/usr/bin/env node
const fs=require('fs');const d=${JSON.stringify(ghState)};const a=process.argv.slice(2);fs.appendFileSync(d+'/log',a.join(' ')+'\\n');
const file=d+'/prs.json';const prs=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):[];const arg=(n)=>a[a.indexOf(n)+1];
const head=()=>fs.existsSync(d+'/wrong-head')?'0'.repeat(40):require('child_process').execFileSync('git',['-C',${JSON.stringify(remote)},'rev-parse','gatecrew/local-1'],{encoding:'utf8'}).trim();
if(a[1]==='list')console.log(JSON.stringify(prs));
if(a[1]==='create'){prs.push({url:'https://github.test/pr/1',title:arg('--title'),body:fs.readFileSync(0,'utf8'),baseRefName:arg('--base'),headRefName:arg('--head'),isCrossRepository:false,state:'OPEN'});fs.writeFileSync(file,JSON.stringify(prs));console.log(prs.at(-1).url);}
if(a[1]==='view')console.log(JSON.stringify({...prs.find((x)=>x.url===a[2]),headRefOid:head()}));
`, { mode: 0o755 });
  const old = { PATH: process.env.PATH, GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND };
  Object.assign(process.env, { PATH: `${p.bin}:${old.PATH}`, GIT_SSH_COMMAND: ssh });
  t.after(() => { for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  return { remote, ghState, puts: (prs) => fs.writeFileSync(path.join(ghState, 'prs.json'), JSON.stringify(prs)) };
}
const BRIEF = '## Clarified\nNo questions: the request is clear\n- Assumed: the old text goes\n## Outcome\nx\n## Constraints\nx\n## Non-goals\nx\n## Acceptance criteria\nx\n';
const PLAN = '## Acceptance criteria\n- AC1: value is good\n- AC2: nothing else changes\n## Reject criteria\nwrong value\n## Out of scope\nrest\n';
const qa = (p, commit) => `PASS\nCommit: ${commit}\nPlan: ${p.store.load(p.id).planSubject}\n- AC1: PASS - ran grep, saw good\n- AC2: PASS - read the diff\n- Mutation: put bad in value.txt -> the grep failed\n`;
const OK = { report: 'APPROVE\nfine\n' };
const NO = { report: 'REJECT\nBLOCKER value.txt:1\n' };

async function toCode(p) {
  p.put('brief.md', BRIEF); advance(p.store, p.id); advance(p.store, p.id);
  p.put('plan.md', PLAN); advance(p.store, p.id);
  p.script('codex', OK); await review(p.store, p.id, 'plan'); advance(p.store, p.id);
  p.answer('plan'); advance(p.store, p.id);
}
async function toDeliver(p) {
  await toCode(p);
  const at = p.commit('good 2\n'); advance(p.store, p.id);
  runTests(p.store, p.id); advance(p.store, p.id);
  p.script('agy', OK); await review(p.store, p.id, 'code'); advance(p.store, p.id);
  p.put('qa.md', qa(p, at)); advance(p.store, p.id);
  p.script('codex', OK); await review(p.store, p.id, 'final'); advance(p.store, p.id);
}

test('an item goes from brief to done, and every step refuses to pass without evidence', async (t) => {
  const p = setup(t);
  assert.throws(() => advance(p.store, p.id), /brief\.md needs/);
  p.put('brief.md', BRIEF); advance(p.store, p.id); advance(p.store, p.id);
  assert.throws(() => advance(p.store, p.id), /plan\.md needs/);
  p.put('plan.md', PLAN); advance(p.store, p.id);
  assert.throws(() => advance(p.store, p.id), /No plan verdict/);
  p.script('codex', OK); await review(p.store, p.id, 'plan'); advance(p.store, p.id);
  assert.throws(() => advance(p.store, p.id), /has not approved/);
  p.answer('plan', 'Not yet');
  assert.throws(() => advance(p.store, p.id), /has not approved/);
  p.answer('plan', 'Approve but rename it');
  assert.throws(() => advance(p.store, p.id), /has not approved/, 'free text is not a yes');
  p.answer('plan'); advance(p.store, p.id);
  assert.throws(() => advance(p.store, p.id), /No new commit/);
  const at = p.commit('good 2\n'); advance(p.store, p.id);
  assert.throws(() => advance(p.store, p.id), /No test run/);
  runTests(p.store, p.id); advance(p.store, p.id);
  assert.throws(() => advance(p.store, p.id), /No code verdict/);
  p.script('agy', OK); await review(p.store, p.id, 'code'); advance(p.store, p.id);
  assert.throws(() => advance(p.store, p.id), /Line 1 of qa\.md/);
  p.put('qa.md', `PASS\n${at}\n`);
  assert.throws(() => advance(p.store, p.id), /Line 2 of qa\.md/);
  p.put('qa.md', `PASS\nCommit: ${at}\n- AC1: PASS - ok\n`);
  assert.throws(() => advance(p.store, p.id), /Line 3 of qa\.md/);
  p.put('qa.md', `${qa(p, git(p.root, 'rev-parse', 'HEAD'))}now at ${at}\n`);
  assert.throws(() => advance(p.store, p.id), /current commit is/, 'a report on another commit does not count');
  p.put('qa.md', qa(p, at).replace(/- AC2.*\n/, ''));
  assert.throws(() => advance(p.store, p.id), /no passing result for AC2/);
  p.put('qa.md', qa(p, at).replace(/(AC2: PASS).*/, '$1'));
  assert.throws(() => advance(p.store, p.id), /no evidence for AC2/);
  p.put('qa.md', qa(p, at)); advance(p.store, p.id);
  p.script('codex', OK); await review(p.store, p.id, 'final'); advance(p.store, p.id);
  assert.equal(p.step(), 'deliver');
  assert.throws(() => advance(p.store, p.id), /gatecrew deliver/);
  p.answer('finish'); advance(p.store, p.id);
  assert.equal(p.step(), 'done');
  assert.equal(git(p.root, 'status', '--porcelain'), '', 'state never shows up as project changes');
  assert.equal(git(p.root, 'worktree', 'list').split('\n').length, 2, 'review checkouts are removed');
});

test('a refused code review needs triage, a fix, new tests and a new review', async (t) => {
  const p = setup(t); await toCode(p);
  const bad = p.commit('good but wrong\n'); advance(p.store, p.id);
  runTests(p.store, p.id); advance(p.store, p.id);
  p.script('agy', NO, OK); await review(p.store, p.id, 'code');
  assert.throws(() => advance(p.store, p.id), /check each finding/);
  await assert.rejects(review(p.store, p.id, 'code'), /check each finding/);
  p.put('reviews/code-1/triage.md', 'accepted\n'); advance(p.store, p.id);
  assert.equal(p.step(), 'fix');
  assert.throws(() => advance(p.store, p.id), /No new commit/);
  p.commit('good right\n');
  assert.throws(() => advance(p.store, p.id), /fixes\.md/);
  p.put('fixes.md', `${bad}: wrong value\n`); advance(p.store, p.id);
  runTests(p.store, p.id); advance(p.store, p.id);
  assert.throws(() => advance(p.store, p.id), /older version/);
  await review(p.store, p.id, 'code');
  assert.match(readText(p.store.file(p.id, 'reviews/code-2/prompt.md')), /previous-triage\.md/);
  advance(p.store, p.id);
  assert.equal(p.step(), 'qa');
});

test('failing tests lead to fix, and three refusals stop for the user', async (t) => {
  const p = setup(t); await toCode(p);
  for (let i = 1; i <= 3; i += 1) {
    const at = p.commit(`bad ${i}\n`);
    if (i > 1) p.put('fixes.md', `${readText(p.store.file(p.id, 'fixes.md'))}\n${p.store.load(p.id).fixFrom}`);
    advance(p.store, p.id);
    assert.notEqual(runTests(p.store, p.id).code, 0);
    advance(p.store, p.id);
    assert.equal(p.store.load(p.id).fixFrom, at);
  }
  assert.match(p.store.load(p.id).blocked.reason, /3 times/);
  p.put('fixes.md', p.store.load(p.id).fixFrom); p.commit('good\n again');
  assert.throws(() => advance(p.store, p.id), /Blocked/);
  p.answer('continue'); advance(p.store, p.id);
  assert.equal(p.step(), 'fix', 'lifting the block does not move the item');
  advance(p.store, p.id);
  assert.equal(p.step(), 'test');
});

test('an edit after approval cancels it', async (t) => {
  const p = setup(t);
  p.put('brief.md', BRIEF); advance(p.store, p.id); advance(p.store, p.id);
  p.put('plan.md', PLAN); advance(p.store, p.id);
  p.script('codex', OK); await review(p.store, p.id, 'plan'); advance(p.store, p.id);
  p.answer('plan');
  p.put('plan.md', `${PLAN}more scope\n`);
  advance(p.store, p.id);
  assert.equal(p.step(), 'plan');
});

test('a change of scope goes back to the plan and asks for approval again', async (t) => {
  const p = setup(t); await toCode(p); p.commit('good 2\n');
  revise(p.store, p.id, 'new requirement');
  p.put('plan.md', `${PLAN}extra\n`); advance(p.store, p.id);
  p.script('codex', OK); await review(p.store, p.id, 'plan'); advance(p.store, p.id);
  assert.throws(() => advance(p.store, p.id), /has not approved/);
  p.answer('plan'); advance(p.store, p.id);
  advance(p.store, p.id);
  assert.equal(p.step(), 'test', 'tests and reviews start over');
  assert.throws(() => advance(p.store, p.id), /No test run/);
});

test('only a clean exit with a well-formed report gives a verdict', () => {
  assert.deepEqual(judge({ code: 0, report: 'APPROVE\n', log: '' }), { verdict: 'APPROVE' });
  assert.equal(judge({ code: 1, report: 'APPROVE\n', log: '' }).verdict, undefined);
  assert.equal(judge({ code: 0, report: '', log: '' }).error, 'empty report');
  for (const report of ['Approve\n', '**APPROVE**\n', 'APPROVE with notes\n', 'Here it is\nAPPROVE\n']) assert.equal(judge({ code: 0, report, log: '' }).verdict, undefined, report);
  assert.equal(judge({ code: 1, report: '', log: 'ERROR: Your workspace is out of credits.' }).quota, true);
  assert.equal(judge({ code: 0, timedOut: true, report: 'APPROVE\n', log: '' }).error, 'timed out');
});

test('Codex runs in its read-only sandbox and never on the real work tree', () => {
  const codex = buildCommand({ cli: 'codex', model: 'm' }, { tree: '/t', inputs: '/i', prompt: 'p', report: '/r' });
  assert.equal(codex.args[codex.args.indexOf('-s') + 1], 'read-only');
  assert.equal(codex.stdin, 'p');
});

test('out of credit: a stand-in approves provisionally, but never the final gate', async (t) => {
  const p = setup(t, { risk: 'high' }); await toCode(p);
  const broke = { code: 1, err: 'ERROR: Your workspace is out of credits.' };
  const at = p.commit('good 2\n'); advance(p.store, p.id);
  runTests(p.store, p.id); advance(p.store, p.id);
  p.script('codex', broke, broke); p.script('agy', OK);
  await review(p.store, p.id, 'code');
  const gate = p.store.load(p.id).gates.code;
  assert.equal(gate.provisional, true);
  assert.equal(gate.model, 'claude-opus-5-5-high');
  assert.match(gate.primaryError, /out of quota/);
  advance(p.store, p.id);
  p.put('qa.md', qa(p, at)); advance(p.store, p.id);
  const before = p.calls().length;
  await review(p.store, p.id, 'final');
  assert.equal(p.calls().length, before + 1, 'no stand-in at the final gate');
  assert.throws(() => advance(p.store, p.id), /No final verdict yet \(out of quota\)/);
});

test('a reviewer that changes its checkout, or hangs, gives no verdict', async (t) => {
  const p = setup(t); await toCode(p); p.commit('good 2\n'); advance(p.store, p.id);
  runTests(p.store, p.id); advance(p.store, p.id);
  p.script('agy', { ...OK, touch: true }, { hang: true });
  await review(p.store, p.id, 'code');
  assert.match(p.store.load(p.id).gates.code.error, /changed files/);
  const file = path.join(p.store.dir, 'config.json');
  const config = JSON.parse(readText(file)); config.reviewers.carbon.timeoutMinutes = 0.02; writeJson(file, config);
  await review(p.store, p.id, 'code');
  assert.equal(p.store.load(p.id).gates.code.error, 'timed out');
});

test('delivery needs approval of this exact commit and text, and a retry reuses the pull request', async (t) => {
  const p = setup(t); await toDeliver(p);
  const { ghState, remote, puts } = github(t, p);
  p.put('pr.md', 'Change the value\n\nBody\n');
  assert.match(deliver(p.store, p.id, { dryRun: true }).commands[0], /push --no-follow-tags --no-recurse-submodules origin/);
  assert.throws(() => deliver(p.store, p.id), /not approved/);
  const asked = question(p.store, p.id, 'deliver');
  assert.match(asked.show, /team\/project[\s\S]*Change the value\n\nBody/, 'the user sees the text that will be sent');
  p.answer('deliver');
  p.put('pr.md', 'Another title\n\nBody\n');
  assert.throws(() => deliver(p.store, p.id), /not approved/);
  p.answer('deliver');
  const good = { url: 'https://github.test/pr/1', title: 'Another title', body: 'Body\r\n', baseRefName: 'main', headRefName: 'gatecrew/local-1', isCrossRepository: false, state: 'OPEN' };
  puts([good, { ...good, url: 'https://github.test/pr/2', baseRefName: 'release' }]);
  assert.throws(() => deliver(p.store, p.id), /pr\/2 is already open/);
  assert.equal(git(remote, 'branch', '--list', 'gatecrew/*'), '', 'nothing left the machine');
  puts([]);
  assert.equal(deliver(p.store, p.id, { waitMs: 1 }).url, 'https://github.test/pr/1');
  p.store.update(p.id, (item) => { item.pr = null; });
  assert.equal(deliver(p.store, p.id, { waitMs: 1 }).url, 'https://github.test/pr/1');
  const made = readText(path.join(ghState, 'log')).split('\n').filter((l) => l.startsWith('pr create'));
  assert.equal(made.length, 1);
  assert.match(made[0], /-R github\.com\/team\/project --head gatecrew\/local-1 --base main/);
  assert.equal(git(remote, 'rev-parse', 'gatecrew/local-1'), head(p.store.load(p.id)));
  advance(p.store, p.id);
  assert.equal(p.step(), 'done');
  assert.match(p.store.load(p.id).history.at(-1).note, /user answered the question/);
});

test('nothing is recorded when the pull request does not show the approved commit', async (t) => {
  const p = setup(t); await toDeliver(p);
  const { ghState } = github(t, p);
  p.put('pr.md', 'Title\n\nBody\n'); p.answer('deliver');
  fs.writeFileSync(path.join(ghState, 'wrong-head'), '');
  assert.throws(() => deliver(p.store, p.id, { waitMs: 1 }), /does not show the approved commit/);
  const item = p.store.load(p.id);
  assert.equal(item.pr, undefined);
  assert.equal(item.running, null, 'a failed delivery frees the item');
});

test('a push goes only to the approved repository', async (t) => {
  const p = setup(t); await toDeliver(p); github(t, p);
  p.put('pr.md', 'Title\n\nBody\n'); p.answer('deliver');
  git(p.root, 'remote', 'set-url', 'origin', 'git@github.com:someone/fork.git');
  assert.throws(() => deliver(p.store, p.id), /not approved/);
  const file = path.join(p.store.dir, 'config.json');
  writeJson(file, { ...JSON.parse(readText(file)), repo: 'team/project' });
  assert.throws(() => question(p.store, p.id, 'deliver'), /pushes to github\.com\/someone\/fork/);
  git(p.root, 'remote', 'set-url', 'origin', 'git@github.com:team/project.git');
  assert.equal(p.store.destination().repo, 'github.com/team/project');
  writeJson(file, { ...JSON.parse(readText(file)), repo: 'enterprise.example/team/project' });
  assert.throws(() => question(p.store, p.id, 'deliver'), /enterprise\.example\/team\/project, but .* github\.com\/team\/project/, 'the same name on another host is another repository');
});

test('git address rewriting cannot send the push elsewhere', async (t) => {
  const p = setup(t); await toDeliver(p);
  const { remote } = github(t, p);
  const url = 'git@github.com:team/project.git';
  git(p.root, 'config', 'remote.origin.pushurl', url);
  git(p.root, 'config', 'remote.gatecrew-delivery.pushurl', 'git@github.com:personal/project.git');
  git(p.root, 'config', 'url.git@github.com:personal/.pushInsteadOf', 'git@github.com:team/');
  p.put('pr.md', 'Title\n\nBody\n'); p.answer('deliver');
  git(p.root, 'config', 'url.git@github.com:personal/.insteadOf', 'git@github.com:team/');
  git(p.root, 'config', 'url.git@github.com:team/.insteadOf', 'git@github.com:alias/');
  git(p.root, 'config', 'remote.origin.pushurl', 'git@github.com:alias/project.git');
  assert.throws(() => deliver(p.store, p.id, { waitMs: 1 }), /would rewrite the approved address/);
  assert.equal(git(remote, 'branch', '--list', 'gatecrew/*'), '');
  git(p.root, 'config', '--unset', 'url.git@github.com:personal/.insteadOf');
  assert.ok(deliver(p.store, p.id, { waitMs: 1 }).url);
  assert.equal(git(remote, 'rev-parse', 'gatecrew/local-1'), head(p.store.load(p.id)));
});

test('the latest choice between pushing and keeping local counts', async (t) => {
  const p = setup(t); await toDeliver(p); github(t, p);
  p.put('pr.md', 'Title\n\nBody\n'); p.answer('deliver'); p.answer('finish');
  assert.throws(() => deliver(p.store, p.id, { waitMs: 1 }), /not approved/);
  p.answer('deliver');
  assert.throws(() => advance(p.store, p.id), /ask the user to keep it local/);
  const finish = question(p.store, p.id, 'finish').byHand.split(' ').at(-1);
  p.store.update(p.id, (item) => { item.running = { kind: 'deliver', pid: process.pid, token: 'x' }; });
  assert.throws(() => approveByCommand(p.store, p.id, 'finish', finish), /a delivery is running/);
  assert.throws(() => question(p.store, p.id, 'finish'), /being delivered/);
  p.store.update(p.id, (item) => { item.running = null; });
  p.answer('finish', 'Not yet');
  assert.ok(deliver(p.store, p.id, { waitMs: 1 }).url, 'declining the other option cancels nothing');
});

test('keeping the work local needs the commit on the branch the user is told', async (t) => {
  const p = setup(t); await toCode(p);
  const { worktree, branch } = p.store.load(p.id);
  git(worktree, 'checkout', '-q', '--detach');
  const at = p.commit('good 2\n'); advance(p.store, p.id);
  runTests(p.store, p.id); advance(p.store, p.id);
  p.script('agy', OK); await review(p.store, p.id, 'code'); advance(p.store, p.id);
  p.put('qa.md', qa(p, at)); advance(p.store, p.id);
  p.script('codex', OK); await review(p.store, p.id, 'final'); advance(p.store, p.id);
  assert.throws(() => question(p.store, p.id, 'finish'), /Bring the branch to that commit/);
  git(worktree, 'branch', '-f', branch, at);
  p.answer('finish'); advance(p.store, p.id);
  assert.equal(p.step(), 'done');
});

test('a suite that times out fails, even when it exits with 0', async (t) => {
  const p = setup(t); await toCode(p); p.commit('good 2\n'); advance(p.store, p.id);
  const file = path.join(p.store.dir, 'config.json');
  writeJson(file, { ...JSON.parse(readText(file)), testCommand: 'trap "exit 0" TERM; sleep 3 >/dev/null 2>&1 & wait', testTimeoutMinutes: 0.01 });
  assert.notEqual(runTests(p.store, p.id).code, 0);
  assert.match(readText(p.store.file(p.id, 'test-last.log')), /ETIMEDOUT/);
  advance(p.store, p.id);
  assert.equal(p.step(), 'fix');
});

test('a browser check that fails to run on the repaired commit blocks QA', async (t) => {
  const p = setup(t); await toCode(p);
  const toQa = async (text) => {
    const at = p.commit(text); advance(p.store, p.id);
    runTests(p.store, p.id); advance(p.store, p.id);
    p.script('agy', OK); await review(p.store, p.id, 'code'); advance(p.store, p.id);
    return at;
  };
  const first = await toQa('good 2\n');
  p.script('agy', NO); await uiCheck(p.store, p.id, 'http://localhost:1');
  p.put('qa.md', qa(p, first).replace('PASS', 'FAIL')); advance(p.store, p.id);
  p.put('fixes.md', `${first}: cause and proof`);
  const second = await toQa('good 3\n');
  p.put('qa.md', qa(p, second));
  p.script('agy', { code: 1, err: 'crashed' }); await uiCheck(p.store, p.id, 'http://localhost:1');
  assert.throws(() => advance(p.store, p.id), /browser check did not pass/);
  p.store.update(p.id, (item) => {
    item.gates.ui = { verdict: 'REJECT', subject: first, n: 1 };
    item.running = { kind: 'review', gate: 'ui', n: 3, subject: second, pid: 999999, token: 'x' };
  });
  assert.throws(() => advance(p.store, p.id), /browser check did not pass/, 'an interrupted check is no pass either');
  p.script('agy', OK); await uiCheck(p.store, p.id, 'http://localhost:1');
  advance(p.store, p.id);
  assert.equal(p.step(), 'final-gate');
});

test('an approval by hand counts only for what was shown', async (t) => {
  const p = setup(t); await toDeliver(p); github(t, p);
  p.put('pr.md', 'Title\n\nBody A\n');
  const code = () => question(p.store, p.id, 'deliver').byHand.split(' ').at(-1);
  assert.throws(() => approveByCommand(p.store, p.id, 'deliver'), /Run "gatecrew ask/);
  const shown = code();
  p.put('pr.md', 'Title\n\nBody B\n');
  assert.throws(() => approveByCommand(p.store, p.id, 'deliver', shown), /changed after the question/);
  const older = code(); const newer = code();
  assert.throws(() => approveByCommand(p.store, p.id, 'deliver', older), /Run "gatecrew ask/, 'a newer question replaces it');
  approveByCommand(p.store, p.id, 'deliver', newer);
  assert.throws(() => approveByCommand(p.store, p.id, 'deliver', newer), /Run "gatecrew ask/, 'it counts once');
  assert.ok(deliver(p.store, p.id, { waitMs: 1 }).url);
});

test('only the approved branch is pushed, whatever git is set to add', async (t) => {
  const p = setup(t); await toDeliver(p);
  const { remote } = github(t, p);
  git(p.root, 'config', 'push.followTags', 'true');
  git(p.root, 'tag', '-a', 'v1', '-m', 'release', p.store.load(p.id).branch);
  p.put('pr.md', 'Title\n\nBody\n'); p.answer('deliver');
  deliver(p.store, p.id, { waitMs: 1 });
  assert.equal(git(remote, 'tag', '--list'), '');
});

test('a rebase onto a newer target can be delivered, a base the target lacks cannot', async (t) => {
  const p = setup(t); await toCode(p);
  const { remote } = github(t, p);
  fs.writeFileSync(path.join(p.root, 'other.txt'), 'x\n');
  git(p.root, 'add', 'other.txt'); git(p.root, 'commit', '-qm', 'newer'); git(p.root, 'push', '-q', remote, 'main');
  p.commit('good 2\n');
  git(p.store.load(p.id).worktree, 'rebase', '-q', 'main');
  advance(p.store, p.id); runTests(p.store, p.id); advance(p.store, p.id);
  p.script('agy', OK); await review(p.store, p.id, 'code'); advance(p.store, p.id);
  p.put('qa.md', qa(p, head(p.store.load(p.id)))); advance(p.store, p.id);
  p.script('codex', OK); await review(p.store, p.id, 'final'); advance(p.store, p.id);
  p.put('pr.md', 'Title\n\nBody\n'); p.answer('deliver');
  const base = p.store.load(p.id).base;
  p.store.update(p.id, (item) => { item.base = head(item); });
  assert.throws(() => deliver(p.store, p.id), /no gate reviewed/);
  p.store.update(p.id, (item) => { item.base = base; });
  assert.ok(deliver(p.store, p.id, { waitMs: 1 }).url);
});

test('an earlier delivery does not complete a revised item', async (t) => {
  const p = setup(t); await toDeliver(p); github(t, p);
  p.put('pr.md', 'Title\n\nBody\n'); p.answer('deliver');
  deliver(p.store, p.id, { waitMs: 1 });
  revise(p.store, p.id, 'stricter');
  assert.equal(p.store.load(p.id).earlierPrs.length, 1, 'the old pull request stays on record');
  advance(p.store, p.id);
  p.script('codex', OK, OK); await review(p.store, p.id, 'plan'); advance(p.store, p.id);
  p.answer('plan'); advance(p.store, p.id); advance(p.store, p.id);
  runTests(p.store, p.id); advance(p.store, p.id);
  p.script('agy', OK); await review(p.store, p.id, 'code'); advance(p.store, p.id);
  p.put('qa.md', qa(p, head(p.store.load(p.id)))); advance(p.store, p.id);
  await review(p.store, p.id, 'final'); advance(p.store, p.id);
  assert.throws(() => advance(p.store, p.id), /Run "gatecrew deliver/);
  p.answer('deliver'); deliver(p.store, p.id, { waitMs: 1 });
  p.put('pr.md', 'Title\n\nOther\n');
  assert.throws(() => advance(p.store, p.id), /Run "gatecrew deliver/, 'the text is not the delivered one');
  p.put('pr.md', 'Title\n\nBody\n'); advance(p.store, p.id);
  assert.equal(p.step(), 'done');
});

test('a corrected QA report takes the item back to QA', async (t) => {
  const p = setup(t); await toDeliver(p);
  const at = head(p.store.load(p.id));
  p.put('qa.md', `${qa(p, at)}one more note\n`);
  assert.throws(() => question(p.store, p.id, 'finish'), /QA report changed/);
  advance(p.store, p.id);
  assert.equal(p.step(), 'qa');
  advance(p.store, p.id);
  assert.throws(() => advance(p.store, p.id), /No final verdict/, 'the final reviewer has not seen this report');
  p.put('qa.md', qa(p, at).replace('PASS', 'FAIL'));
  advance(p.store, p.id); advance(p.store, p.id);
  assert.equal(p.step(), 'fix');
});

test('git settings cannot hide an uncommitted file', async (t) => {
  const p = setup(t); await toCode(p); p.commit('good 2\n'); advance(p.store, p.id);
  git(p.root, 'config', 'status.showUntrackedFiles', 'no');
  const extra = path.join(p.store.load(p.id).worktree, 'extra.test.js');
  fs.writeFileSync(extra, 'x');
  assert.throws(() => runTests(p.store, p.id), /Uncommitted files/);
  fs.rmSync(extra);
  runTests(p.store, p.id); advance(p.store, p.id);
  p.script('agy', { ...OK, touch: true }); await review(p.store, p.id, 'code');
  assert.match(p.store.load(p.id).gates.code.error, /changed files/);
});

test('a revision can raise the risk, and the code gate then uses the strict reviewer', async (t) => {
  const p = setup(t); await toCode(p);
  assert.throws(() => revise(p.store, p.id, 'x', { risk: 'normal' }), /only raise/);
  const early = p.store.create({ title: 'Other' }).id;
  assert.throws(() => revise(p.store, early, 'x'), /Nothing to revise/);
  revise(p.store, early, 'a migration too', { risk: 'high' });
  assert.deepEqual([p.store.load(early).risk, p.store.load(early).step], ['high', 'clarify']);
  revise(p.store, p.id, 'adds a migration', { risk: 'high' });
  assert.match(p.store.load(p.id).history.at(-1).note, /risk raised to high/);
  advance(p.store, p.id);
  p.script('codex', OK, OK); await review(p.store, p.id, 'plan'); advance(p.store, p.id);
  p.answer('plan'); advance(p.store, p.id);
  p.commit('good 2\n'); advance(p.store, p.id); runTests(p.store, p.id); advance(p.store, p.id);
  await review(p.store, p.id, 'code');
  assert.equal(p.store.load(p.id).gates.code.reviewer, 'codex');
});

test('the guard stops pushes, self-approval and state edits, and leaves other work alone', async (t) => {
  const p = setup(t);
  const bash = (command, cwd = p.root) => guard({ cwd, tool_name: 'Bash', tool_input: { command } });
  for (const c of ['git push', 'git -C /x push origin main', 'git -c a=b --no-pager push', 'node "/some path/bin/gatecrew" approve LOCAL-1 plan', 'cd a && git push -f', 'bash -c "git push"', 'gh pr create --fill', 'gh pr merge 3', 'gh -R team/project pr create', '"/some path/bin/gatecrew" approve LOCAL-1 deliver', 'gatecrew approve LOCAL-1 plan', '/x/bin/gatecrew approve LOCAL-1 plan', 'echo {} > .gatecrew/items/LOCAL-1/state.json']) assert.ok(bash(c), c);
  for (const c of ['git status', 'git stash push -m work', 'git commit -m "explain git push"', 'git stash', 'cat .gatecrew/items/LOCAL-1/state.json', 'gatecrew advance LOCAL-1', 'gh pr view 3']) assert.equal(bash(c), null, c);
  assert.equal(bash('git push', os.tmpdir()), null, 'other projects are not affected');
  const second = p.store.create({ title: 'second' }).id;
  p.byHand('drop', second); drop(p.store, second);
  assert.match(bash('git push'), /LOCAL-1/, 'a closed item does not lift protection of an open one');
  assert.ok(guard({ cwd: p.root, tool_name: 'Write', tool_input: { file_path: p.store.file(p.id, 'approvals.jsonl') } }));
  assert.equal(guard({ cwd: p.root, tool_name: 'Write', tool_input: { file_path: p.store.file(p.id, 'plan.md') } }), null);
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', cwd: p.root, tool_name: 'Bash', tool_input: { command: 'git push' } });
  assert.equal(spawnSync('node', [HOOK], { input }).status, 2);
});

test('direct messages are kept with sender and receiver, also from inside the work tree', async (t) => {
  const p = setup(t); await toCode(p);
  record({ cwd: p.store.load(p.id).worktree, agent_type: 'gatecrew:coder', tool_name: 'SendMessage', tool_input: { to: 'reviewer', message: '<b>why?</b>' } });
  const [message] = p.store.lines(p.id, 'messages.jsonl');
  assert.deepEqual([message.from, message.to, message.text], ['coder', 'reviewer', '<b>why?</b>']);
  assert.ok(render(p.store).includes('&#60;b&#62;why?'));
  const shared = render(p.store, { shared: true });
  assert.ok(!shared.includes('why?') && !shared.includes(p.root), 'the shared page has no messages or local paths');
});

test('a reviewer that is not installed is reported, not passed', async (t) => {
  const p = setup(t);
  p.put('brief.md', BRIEF); advance(p.store, p.id); advance(p.store, p.id);
  p.put('plan.md', PLAN); advance(p.store, p.id);
  fs.rmSync(path.join(p.bin, 'codex'));
  await review(p.store, p.id, 'plan');
  assert.equal(p.store.load(p.id).gates.plan.error, 'exit code 127');
  assert.equal(p.store.load(p.id).running, null);
});

test('QA cannot pass while the browser check of the same commit is refused', async (t) => {
  const p = setup(t); await toCode(p);
  const at = p.commit('good 2\n'); advance(p.store, p.id);
  runTests(p.store, p.id); advance(p.store, p.id);
  p.script('agy', OK, NO, OK); await review(p.store, p.id, 'code'); advance(p.store, p.id);
  p.put('qa.md', qa(p, at));
  await uiCheck(p.store, p.id, 'http://localhost:3000');
  assert.throws(() => advance(p.store, p.id), /browser check did not pass/);
  await uiCheck(p.store, p.id, 'http://localhost:3000'); advance(p.store, p.id);
  assert.equal(p.step(), 'final-gate');
});

test('a project keeps one artifact link', (t) => {
  const p = setup(t);
  const link = { slug: 'aaaaaaaa-1111', url: 'https://claude.ai/artifact/a' };
  assert.equal(beginShare(p.store).action, 'create');
  assert.throws(() => beginShare(new Store(p.root)), /never finished/, 'a second session cannot create another one');
  cancelShare(p.store); beginShare(p.store);
  saveArtifactLink(p.store, link); saveArtifactLink(new Store(p.root), link);
  assert.throws(() => saveArtifactLink(p.store, { slug: 'bbbbbbbb-2222', url: 'https://claude.ai/artifact/b' }), /already uses/);
  assert.equal(beginShare(p.store).slug, link.slug);
  p.store.create({ title: 'Fix /Users/dev/private/example now' });
  const { file } = writeShare(p.store);
  for (const title of ['See ~/.npmrc', 'See C:\\secrets.txt', 'See /Users/Alice Smith/Payroll.xlsx']) p.store.create({ title });
  const page = readText(writeShare(p.store).file);
  for (const text of ['/Users/dev', 'npmrc', 'secrets', 'Smith', 'Payroll']) assert.ok(!page.includes(text), text);
  assert.ok(readText(file).includes('Fix [path]'));
});

test('a commit or plan edit after QA sends the item back instead of reusing evidence', async (t) => {
  const p = setup(t); await toDeliver(p);
  p.commit('good 3\n');
  assert.throws(() => question(p.store, p.id, 'finish') && deliver(p.store, p.id), /earlier evidence no longer counts/);
  advance(p.store, p.id);
  assert.equal(p.step(), 'test');
  runTests(p.store, p.id); advance(p.store, p.id);
  p.put('plan.md', `${PLAN}weaker\n`);
  await assert.rejects(async () => review(p.store, p.id, 'code'), /earlier evidence no longer counts/);
  advance(p.store, p.id);
  assert.equal(p.step(), 'plan');
  assert.deepEqual(p.store.load(p.id).gates, {});
});

test('a test run counts only for a clean commit that stays put', async (t) => {
  const p = setup(t); await toCode(p); p.commit('bad\n'); advance(p.store, p.id);
  const { worktree } = p.store.load(p.id);
  fs.writeFileSync(path.join(worktree, 'value.txt'), 'good\n');
  assert.throws(() => runTests(p.store, p.id), /Uncommitted files/);
  git(worktree, 'checkout', '--', '.');
  const file = path.join(p.store.dir, 'config.json');
  writeJson(file, { ...JSON.parse(readText(file)), testCommand: 'echo x > left-behind.txt' });
  assert.throws(() => runTests(p.store, p.id), /changed during the test run/);
  assert.equal(p.store.load(p.id).tests.length, 0);
});

test('an item cannot advance, or be reviewed twice, while a review runs', async (t) => {
  const p = setup(t); await toCode(p); p.commit('good 2\n'); advance(p.store, p.id);
  runTests(p.store, p.id); advance(p.store, p.id);
  p.script('agy', OK, NO);
  await review(p.store, p.id, 'code');
  const second = review(p.store, p.id, 'code');
  assert.throws(() => advance(p.store, p.id), /is running/);
  await assert.rejects(async () => review(p.store, p.id, 'code'), /is running/);
  assert.throws(() => revise(p.store, p.id, 'x'), /is running/);
  await second;
  assert.equal(p.store.load(p.id).gates.code.verdict, 'REJECT');
});

test('an answer counts once, and only for the exact question', async (t) => {
  const p = setup(t);
  p.put('brief.md', BRIEF); advance(p.store, p.id); advance(p.store, p.id);
  p.put('plan.md', PLAN); advance(p.store, p.id);
  p.script('codex', OK); await review(p.store, p.id, 'plan'); advance(p.store, p.id);
  const say = (text) => record({ cwd: p.root, tool_name: 'AskUserQuestion', tool_response: { answers: { [text]: 'Approve' } } });
  const asked = question(p.store, p.id, 'plan').ask.questions[0].question;
  assert.match(say(`Should I edit this draft: ${asked}`)[0], /reworded/);
  assert.equal(p.store.lines(p.id, 'approvals.jsonl').length, 0);
  assert.deepEqual(say(asked), []);
  assert.match(say(asked)[0], /answered already/);
  assert.deepEqual(say('An unrelated question?'), []);
  advance(p.store, p.id);
  assert.match(p.store.load(p.id).history.at(-1).note, /user answered the question/);
  assert.throws(() => question(p.store, p.id, 'deliver'), /asked at step deliver/);
});

test('after three refusals dismissed by the lead, the user can allow a fresh review', async (t) => {
  const p = setup(t); await toCode(p); p.commit('good 2\n'); advance(p.store, p.id);
  runTests(p.store, p.id); advance(p.store, p.id);
  p.script('agy', NO, NO, NO, OK);
  for (let n = 1; n <= 3; n += 1) { await review(p.store, p.id, 'code'); p.put(`reviews/code-${n}/triage.md`, 'dismissed: evidence\n'); }
  await assert.rejects(async () => review(p.store, p.id, 'code'), /Blocked/);
  p.byHand('continue'); advance(p.store, p.id);
  assert.match(p.store.load(p.id).history.at(-1).note, /by the gatecrew approve command/);
  await review(p.store, p.id, 'code'); advance(p.store, p.id);
  assert.equal(p.step(), 'qa');
});

test('a job that died voids the pass it was replacing', async (t) => {
  const p = setup(t); await toCode(p); p.commit('good 2\n'); advance(p.store, p.id);
  runTests(p.store, p.id);
  p.store.update(p.id, (item) => { item.running = { kind: 'test', pid: 999999, token: 'x' }; });
  assert.throws(() => advance(p.store, p.id), /No test run/);
  runTests(p.store, p.id); advance(p.store, p.id);
  p.script('agy', OK, OK); await review(p.store, p.id, 'code');
  p.store.update(p.id, (item) => { item.running = { kind: 'review', gate: 'code', n: 2, pid: 999999, token: 'x' }; });
  assert.throws(() => advance(p.store, p.id), /interrupted/);
  await review(p.store, p.id, 'code'); advance(p.store, p.id);
  assert.equal(p.step(), 'qa');
});

test('a revised plan with unchanged code still needs new QA and a new approval', async (t) => {
  const p = setup(t); await toDeliver(p);
  const old = readText(p.store.file(p.id, 'qa.md'));
  revise(p.store, p.id, 'stricter');
  p.put('plan.md', PLAN.replace('value is good', 'value is good and checked')); advance(p.store, p.id);
  p.script('codex', OK); await review(p.store, p.id, 'plan'); advance(p.store, p.id);
  p.answer('plan'); advance(p.store, p.id); advance(p.store, p.id);
  runTests(p.store, p.id); advance(p.store, p.id);
  p.script('agy', OK); await review(p.store, p.id, 'code'); advance(p.store, p.id);
  p.put('qa.md', old);
  assert.throws(() => advance(p.store, p.id), /Line 3 of qa\.md/);
});

test('an approval does not survive leaving the step', async (t) => {
  const p = setup(t);
  const toApproval = async () => { p.script('codex', OK); await review(p.store, p.id, 'plan'); advance(p.store, p.id); };
  p.put('brief.md', BRIEF); advance(p.store, p.id); advance(p.store, p.id);
  p.put('plan.md', PLAN); advance(p.store, p.id); await toApproval();
  const early = question(p.store, p.id, 'plan').ask.questions[0].question;
  p.answer('plan');
  revise(p.store, p.id, 'again'); advance(p.store, p.id); await toApproval();
  assert.throws(() => advance(p.store, p.id), /has not approved/);
  assert.match(record({ cwd: p.root, tool_name: 'AskUserQuestion', tool_response: { answers: { [early]: 'Approve' } } })[0], /not recorded/);
  assert.throws(() => advance(p.store, p.id), /has not approved/);
});

test('criteria are read from the whole section, and a plan without them is not reviewed', async (t) => {
  assert.deepEqual(criteria('## Acceptance criteria\n- AC1: a\n### More\n- **AC2**: b, see AC9\n## Next\n- see AC3\n'), ['AC1', 'AC2']);
  assert.deepEqual(criteria('## Acceptance criteria\nAll of these hold.\n- AC1: a\n  - detail\n'), ['AC1']);
  for (const line of ['- AC2 — reject bad input', '- reject bad input', '| AC2 | x |', '* ac2: x', '- [ ] AC2: x', '  - AC-2: x']) {
    assert.throws(() => criteria(`## Acceptance criteria\n- AC1: a\n${line}\n`), /line 3 is not a numbered criterion/, line);
  }
  assert.throws(() => criteria('## Acceptance criteria (API)\n- AC1: a\n## Acceptance criteria (UI)\n- AC2: b\n'), /lines 1, 3/);
  assert.throws(() => criteria('## Acceptance criteria (API)\n- AC1: a\n## Rest\n  ## Acceptance criteria (UI)\n- AC2: b\n'), /lines 1, 4/);
  assert.throws(() => criteria('## Acceptance criteria\n- AC1: a\n## UI\n- AC2: b\n'), /line 4 defines AC2 outside/);
  assert.deepEqual(criteria('```md\n## Acceptance criteria\n- AC9: sample\n```\n## Acceptance criteria\n- AC1: a\n## Steps\n- AC1: covered by the test\n'), ['AC1']);
  const p = setup(t);
  p.put('brief.md', BRIEF); advance(p.store, p.id); advance(p.store, p.id);
  p.put('plan.md', PLAN); advance(p.store, p.id);
  p.put('plan.md', PLAN.replace(/- AC.*\n/g, ''));
  await assert.rejects(async () => review(p.store, p.id, 'plan'), /Number each acceptance criterion/);
  p.put('plan.md', `${PLAN}`.replace('AC2', 'AC1'));
  await assert.rejects(async () => review(p.store, p.id, 'plan'), /AC1 twice/);
});

test('processes that find the same abandoned lock still take turns', async (t) => {
  const p = setup(t);
  const lock = path.join(p.base, 'busy.lock'); const count = path.join(p.base, 'count');
  fs.writeFileSync(lock, '999999'); fs.writeFileSync(count, '0');
  const code = `import fs from 'node:fs'; import { withLock } from ${JSON.stringify(new URL('../lib/util.mjs', import.meta.url).href)};
for (let i = 0; i < 25; i += 1) withLock(${JSON.stringify(lock)}, () => { const n = Number(fs.readFileSync(${JSON.stringify(count)}, 'utf8')); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1); fs.writeFileSync(${JSON.stringify(count)}, String(n + 1)); }, { stepMs: 2 });`;
  const codes = await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve) => { spawn(process.execPath, ['--input-type=module', '-e', code]).on('close', resolve); })));
  assert.deepEqual(codes, [0, 0, 0, 0]);
  assert.equal(readText(count), '100');
});

test('work starts from the branch the pull request targets', async (t) => {
  const p = setup(t);
  const file = path.join(p.store.dir, 'config.json');
  writeJson(file, { ...JSON.parse(readText(file)), baseBranch: 'main' });
  const main = git(p.root, 'rev-parse', 'main');
  git(p.root, 'checkout', '-qb', 'feature'); git(p.root, 'commit', '-q', '--allow-empty', '-m', 'unrelated');
  await toCode(p);
  assert.equal(p.store.load(p.id).base, main);
});

test('a lock left by a dead process does not block, and init keeps settings', (t) => {
  const p = setup(t);
  const lock = path.join(p.store.dir, 'x.lock'); fs.writeFileSync(lock, '999999');
  assert.equal(withLock(lock, () => 'in', { waitMs: 500 }), 'in');
  Store.init(p.root);
  assert.equal(p.store.config().testCommand, 'grep -q good value.txt');
});
