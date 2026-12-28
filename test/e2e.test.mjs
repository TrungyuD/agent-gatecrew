import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, head } from '../lib/store.mjs';
import { advance, e2eCriteria, readQa, requirePlanShape } from '../lib/machine.mjs';
import { question, runTests } from '../lib/actions.mjs';
import { parseJunit, runE2e, stateOf } from '../lib/e2e.mjs';
import { record } from '../lib/hooks.mjs';
import { render } from '../lib/dashboard.mjs';
import { git, readText, writeJson } from '../lib/util.mjs';

const BRIEF = '## Clarified\nNo questions: the request is clear\n- Assumed: the old text goes\n## Outcome\nx\n## Constraints\nx\n## Non-goals\nx\n## Acceptance criteria\nx\n';
const plan = (criteria) => `## Acceptance criteria\n${criteria}\n## Reject criteria\nx\n## Out of scope\nx\n`;
const MARKED = plan('- AC1 [e2e]: says new\n- AC2 [e2e-keep]: still says hello\n- AC3: tidy');

// A real scenario runner in miniature: each line of e2e/spec.txt is "title => text app.txt must contain".
const RUNNER = `const fs=require('fs');const app=fs.readFileSync('app.txt','utf8');
if(app.includes('hang'))setInterval(()=>{},1000);else{
let bad=0;const cases=fs.readFileSync('e2e/spec.txt','utf8').trim().split('\\n').map((l)=>{const [t,want]=l.split(' => ');
if(want==='skip')return '<testcase name="'+t+'"><skipped/></testcase>';
if(app.includes(want))return '<testcase name="'+t+'"/>';bad=1;return '<testcase name="'+t+'"><failure message="no '+want+'"/></testcase>';});
if(!app.includes('silent'))fs.writeFileSync(process.env.E2E_JUNIT,'<testsuites><testsuite>'+cases.join('')+'</testsuite></testsuites>');
fs.writeFileSync(process.env.E2E_OUT+'/final.png','x');process.exit(app.includes('silent')?3:bad);}`;

function setup(t, { criteria = MARKED, e2e = {} } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gatecrew-e2e-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(root, 'app.txt'), 'hello\n');
  fs.writeFileSync(path.join(root, 'runner.cjs'), RUNNER);
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'base');
  const store = Store.init(root, { testCommand: 'true', e2eCommand: 'node runner.cjs' });
  const file = path.join(store.dir, 'config.json');
  const config = JSON.parse(readText(file));
  writeJson(file, { ...config, heavyPrefix: [], e2e: { ...config.e2e, ...e2e } });
  const id = store.create({ title: 'Say new' }).id;
  const put = (name, text) => fs.writeFileSync(store.file(id, name), text);
  put('brief.md', BRIEF); advance(store, id); advance(store, id);
  put('plan.md', criteria); advance(store, id);
  // The plan gate has its own tests; here it only has to be passed.
  store.update(id, (item) => {
    item.base = git(root, 'rev-parse', 'HEAD'); item.baseBranch = 'main';
    item.gates.plan = { verdict: 'APPROVE', n: 1, subject: item.history.length ? undefined : null };
  });
  return {
    root, store, id, put,
    async start(planDigest) {
      store.update(id, (item) => { item.gates.plan.subject = planDigest(store, item); });
      advance(store, id);
      const asked = question(store, id, 'plan').ask.questions[0].question;
      record({ cwd: root, tool_name: 'AskUserQuestion', tool_response: { answers: { [asked]: 'Approve' } } });
      advance(store, id);
    },
    commit(files) {
      const { worktree } = store.load(id);
      for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(worktree, name)), { recursive: true });
        fs.writeFileSync(path.join(worktree, name), text);
        git(worktree, 'add', name);
      }
      git(worktree, 'commit', '-qm', 'change');
      return head(store.load(id));
    },
    step: () => store.load(id).step,
  };
}
const GOOD = '[AC1] says new => new\n[AC2] greets => hello\n';
async function toTest(t, files, options) {
  const p = setup(t, options);
  const { planDigest } = await import('../lib/machine.mjs');
  await p.start(planDigest);
  p.commit(files); advance(p.store, p.id); runTests(p.store, p.id);
  return p;
}

test('scenarios pass on the change and fail on the old code, and only then the item moves on', async (t) => {
  const p = await toTest(t, { 'app.txt': 'hello new\n', 'e2e/spec.txt': GOOD });
  assert.throws(() => advance(p.store, p.id), /The plan asks for E2E/);
  const result = await runE2e(p.store, p.id);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.rows.map((r) => [r.id, r.now, r.before]), [['AC1', 'pass', 'fail'], ['AC2', 'pass', 'pass']]);
  assert.match(readText(result.report), /Result: PASS[\s\S]*AC1[^\n]*fail: no new/);
  assert.ok(!fs.existsSync(path.join(p.store.dir, 'worktrees', `${p.id}-base`)), 'the old checkout is gone');
  const page = render(p.store);
  assert.match(page, /E2E: passed, 2 criteria/);
  assert.match(page, /href="items\/LOCAL-1\/e2e\/[0-9a-f]{8}\/now\/final\.png"/);
  assert.ok(!render(p.store, { shared: true }).includes('final.png'));
  advance(p.store, p.id);
  assert.equal(p.step(), 'code-gate');
  p.commit({ 'app.txt': 'hello new!\n' }); advance(p.store, p.id);
  assert.equal(p.step(), 'test', 'a new commit needs new scenarios runs');
});

test('a scenario for existing behaviour that checks something new is named as such', async (t) => {
  const p = await toTest(t, { 'app.txt': 'hello new\n', 'e2e/spec.txt': `${GOOD}[AC4] first load => new\n` }, { criteria: MARKED.replace('- AC3: tidy', '- AC3: tidy\n- AC4 [e2e-keep]: first load') });
  const result = await runE2e(p.store, p.id);
  assert.equal(result.error, null);
  assert.match(result.problems.join(), /AC4 is marked as existing behaviour/);
});

test('the old code can have a command of its own', async (t) => {
  const p = await toTest(t, { 'app.txt': 'hello new\n', 'e2e/spec.txt': GOOD }, { e2e: { oldCommand: 'node runner.cjs; code=$?; touch "$E2E_OUT/old.json"; exit $code' } });
  const result = await runE2e(p.store, p.id);
  assert.equal(result.ok, true);
  assert.deepEqual(result.files.filter((f) => f.endsWith('old.json')).map((f) => path.basename(path.dirname(f))), ['old-code']);
});

test('a scenario that also passes on the old code proves nothing', async (t) => {
  const p = await toTest(t, { 'app.txt': 'hello new\n', 'e2e/spec.txt': '[AC1] opens => hello\n[AC2] greets => hello\n' });
  assert.match((await runE2e(p.store, p.id)).problems[0], /AC1 also passes on the old code/);
  advance(p.store, p.id);
  assert.equal(p.step(), 'fix');
});

for (const [name, spec, expected] of [
  ['missing', '[AC2] greets => hello\n', /AC1 has no scenario/],
  ['skipped', '[AC1] later => skip\n[AC2] greets => hello\n', /AC1: a scenario is skipped/],
  ['failing', '[AC1] says more => more\n[AC2] greets => hello\n', /AC1: a scenario fails/],
  ['failing beside the criteria', `${GOOD}something else => absent\n`, /another scenario fails/],
]) {
  test(`a ${name} scenario fails E2E`, async (t) => {
    const p = await toTest(t, { 'app.txt': 'hello new\n', 'e2e/spec.txt': spec });
    const result = await runE2e(p.store, p.id);
    assert.equal(result.ok, false);
    assert.match(result.problems.join('\n'), expected);
  });
}

test('a run without results, or an old app that is broken, is no result rather than a pass or a failure', async (t) => {
  const p = await toTest(t, { 'app.txt': 'hello new silent\n', 'e2e/spec.txt': GOOD });
  assert.match((await runE2e(p.store, p.id)).error, /no scenario results/);
  assert.throws(() => advance(p.store, p.id), /E2E gave no result/);
  assert.equal(p.step(), 'test');
  const q = await toTest(t, { 'app.txt': 'hello new\n', 'e2e/spec.txt': GOOD }, { e2e: { setup: 'echo broken > app.txt' } });
  assert.match((await runE2e(q.store, q.id)).error, /AC2 checks existing behaviour but does not pass on the old code/);
  const r = await toTest(t, { 'app.txt': 'hello new hang\n', 'e2e/spec.txt': GOOD }, { e2e: { timeoutMinutes: 0.01 } });
  assert.equal((await runE2e(r.store, r.id)).error, 'timed out');
});

test('E2E needs a passing suite, and files left in the worktree void the run', async (t) => {
  const p = await toTest(t, { 'app.txt': 'hello new\n', 'e2e/spec.txt': GOOD });
  p.store.update(p.id, (item) => { item.tests = []; });
  await assert.rejects(runE2e(p.store, p.id), /follows a passing suite/);
  runTests(p.store, p.id);
  const file = path.join(p.store.dir, 'config.json');
  const config = JSON.parse(readText(file));
  writeJson(file, { ...config, e2e: { ...config.e2e, command: 'node runner.cjs; touch left.txt' } });
  await assert.rejects(runE2e(p.store, p.id), /does not count/);
  assert.equal(p.store.load(p.id).e2e, null);
});

test('the plan says what E2E covers', () => {
  const on = { e2e: { command: 'x' } }; const off = { e2e: { command: null } };
  assert.deepEqual(e2eCriteria(MARKED), [{ id: 'AC1', mark: 'e2e' }, { id: 'AC2', mark: 'e2e-keep' }]);
  requirePlanShape(MARKED, on);
  assert.throws(() => requirePlanShape(MARKED, off), /no E2E command/);
  assert.throws(() => requirePlanShape(plan('- AC1: a'), on), /Mark the criteria/);
  requirePlanShape(`${plan('- AC1: a')}E2E: not needed - only a build script changes\n`, on);
  requirePlanShape(plan('- AC1: a'), off);
  assert.throws(() => e2eCriteria(plan('- AC1 [e2e-all]: a')), /not a numbered criterion/);
});

test('QA must show that the tests can fail', () => {
  const report = 'PASS\nCommit: 12345678\nPlan: p\n- AC1: PASS - ran it\n';
  assert.throws(() => readQa(report, ['AC1'], 'p'), /Mutation/);
  assert.equal(readQa(`${report}- Mutation: removed the check -> test 3 failed\n`, ['AC1'], 'p').verdict, 'PASS');
});

test('JUnit results are read as written by real tools', () => {
  const cases = parseJunit(`<?xml version="1.0"?><testsuites><testsuite name="a>b">
<testcase name="cart &#8250; [AC1, AC3] pays &amp; leaves" classname="x"><system-out><![CDATA[</testcase><failure>]]></system-out></testcase>
<testcase classname="x" name='[AC2] a > b'><failure message="Expected &quot;1&quot;&#10;more">trace</failure></testcase>
<testcase name="[AC10] z"/><testcase name="[AC4] later"><skipped/></testcase><testcase name="[AC4] now"/></testsuite></testsuites>`);
  assert.deepEqual(cases.map((c) => c.state), ['pass', 'fail', 'pass', 'skipped', 'pass']);
  assert.equal(cases[0].name, 'cart › [AC1, AC3] pays & leaves');
  assert.equal(cases[1].message, 'Expected "1"');
  assert.deepEqual(['AC1', 'AC2', 'AC3', 'AC4', 'AC5'].map((id) => stateOf(cases, id).state), ['pass', 'fail', 'pass', 'skipped', 'missing']);
});
