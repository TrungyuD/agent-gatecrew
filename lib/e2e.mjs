import fs from 'node:fs';
import path from 'node:path';
import { head, isClean } from './store.mjs';
import { e2eCriteria, release, requireFresh, reserve } from './machine.mjs';
import { execute } from './review.mjs';
import { heavyPrefix, testLock } from './actions.mjs';
import { fail, firstLine, git, now, readText, run, writeAtomic } from './util.mjs';

// JUnit XML, because Playwright, Cypress, Vitest, Jest, pytest and node --test can all write it.
export function parseJunit(xml) {
  const text = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, (part) => part.slice(9, -3).replace(/[<>&]/g, ' ')).replace(/<!--[\s\S]*?-->/g, '');
  const attribute = (attributes, name) => decode(attributes.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`))?.slice(1).find((v) => v !== undefined) ?? '');
  return [...text.matchAll(/<testcase\b((?:[^"'>]|"[^"]*"|'[^']*')*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)].map(([, attributes, body = '']) => {
    const broken = body.match(/<(?:failure|error)\b((?:[^"'>]|"[^"]*"|'[^']*')*)>?([^<]*)/);
    const state = broken ? 'fail' : /<skipped\b/.test(body) ? 'skipped' : 'pass';
    return { name: attribute(attributes, 'name'), state, message: broken ? firstLine((attribute(broken[1], 'message') || decode(broken[2])).trim()).slice(0, 200) : '' };
  });
}
const decode = (text) => text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(lt|gt|quot|apos|amp));/gi, (_, dec, hex, name) => (name ? { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[name.toLowerCase()] : String.fromCodePoint(parseInt(dec ?? hex, dec ? 10 : 16))));

// A scenario names its criteria in brackets: "[AC1] a guest can check out", or "[AC1, AC3] ...".
export function stateOf(cases, id) {
  const own = cases.filter(({ name }) => (name.match(/\[[^\]]*\]/g) ?? []).some((part) => new RegExp(`\\b${id}\\b`).test(part)));
  const state = !own.length ? 'missing' : ['fail', 'skipped', 'pass'].find((s) => own.some((c) => c.state === s));
  return { state, own };
}

async function runIn(tree, dir, { store, config, commandLine }) {
  fs.mkdirSync(dir, { recursive: true });
  const report = path.join(dir, 'junit.xml');
  const env = {
    ...process.env,
    // Usual configs then start their own server instead of using one that happens to run on that port.
    CI: '1',
    E2E_OUT: dir, E2E_JUNIT: report, PLAYWRIGHT_JUNIT_OUTPUT_FILE: report, PLAYWRIGHT_JUNIT_OUTPUT_NAME: report,
    PATH: [path.join(tree, 'node_modules/.bin'), path.join(store.root, 'node_modules/.bin'), process.env.PATH].join(path.delimiter),
  };
  const [command, ...args] = [...heavyPrefix(config), '/bin/sh', '-c', commandLine];
  const ended = await execute({ command, args, stdin: '' }, { cwd: tree, env, timeoutMs: config.e2e.timeoutMinutes * 60000, outFile: path.join(dir, 'out.log'), errFile: path.join(dir, 'err.log') });
  return { ...ended, cases: parseJunit(readText(report)) };
}
function problemOf({ timedOut, code, cases }, dir) {
  if (timedOut) return 'timed out';
  if (!cases.length) return `no scenario results in ${path.join(dir, 'junit.xml')} (exit ${code})`;
  if (code !== 0 && !cases.some((c) => c.state === 'fail')) return `exit code ${code} although no scenario failed`;
  return null;
}

// The old code with the new scenarios laid over it. It sits beside the item's worktree, so both find the same node_modules.
async function onOldCode(store, item, commit, dir, config) {
  const tree = path.join(store.dir, 'worktrees', `${item.id}-base`);
  const remove = () => {
    run('git', ['-C', store.root, 'worktree', 'remove', '--force', tree]);
    fs.rmSync(tree, { recursive: true, force: true });
    run('git', ['-C', store.root, 'worktree', 'prune']);
  };
  remove();
  try {
    git(store.root, 'worktree', 'add', '--detach', tree, item.base);
    const found = run('git', ['-C', item.worktree, 'diff', '--name-only', '--diff-filter=d', '-z', item.base, commit, '--', ...config.e2e.paths]);
    if (found.code !== 0) return { error: `could not list the scenario files: ${found.err.trim()}` };
    const files = found.out.split('\0').filter(Boolean);
    if (files.length) git(tree, 'checkout', commit, '--', ...files);
    if (config.e2e.setup) {
      const setup = await runIn(tree, path.join(dir, 'setup'), { store, config, commandLine: config.e2e.setup });
      if (setup.timedOut || setup.code !== 0) return { error: `the setup command failed (exit ${setup.code})` };
    }
    const result = await runIn(tree, dir, { store, config, commandLine: config.e2e.oldCommand ?? config.e2e.command });
    const error = problemOf(result, dir);
    return error ? { error } : result;
  } finally { remove(); }
}

function judgeE2e(marked, now_, old) {
  const rows = marked.map(({ id, mark }) => {
    const current = stateOf(now_.cases, id);
    const before = old?.cases ? stateOf(old.cases, id) : null;
    return { id, keep: mark === 'e2e-keep', scenarios: current.own.map((c) => c.name), now: current.state, before: before?.state ?? null, beforeMessage: before?.own.find((c) => c.message)?.message ?? '' };
  });
  const problems = [
    ...rows.filter((r) => r.now === 'missing').map((r) => `${r.id} has no scenario; put [${r.id}] in its title`),
    ...rows.filter((r) => ['fail', 'skipped'].includes(r.now)).map((r) => `${r.id}: a scenario ${r.now === 'fail' ? 'fails' : 'is skipped'}`),
    ...(now_.cases.some((c) => c.state === 'fail') && rows.every((r) => r.now !== 'fail') ? ['another scenario fails'] : []),
  ];
  if (!old || problems.length) return { rows, problems };
  if (old.error) return { rows, problems, error: `The scenarios could not be tried on the old code: ${old.error}` };
  // Behaviour that already worked must work there too. If it does not, "fails on the old code" proves nothing.
  const kept = rows.filter((r) => r.keep);
  const dead = kept.find((r) => r.before !== 'pass');
  if (dead && !kept.some((r) => r.before === 'pass')) return { rows, problems, error: `${dead.id} checks existing behaviour but does not pass on the old code, so the old app may not have started` };
  const unseen = rows.find((r) => !r.keep && !['pass', 'fail'].includes(r.before));
  if (unseen) return { rows, problems, error: `${unseen.id} gave no result on the old code` };
  problems.push(...kept.filter((r) => r.before !== 'pass').map((r) => `${r.id} is marked as existing behaviour, but its scenario does not pass on the old code: it checks something new, or the mark is wrong`));
  problems.push(...rows.filter((r) => !r.keep && r.before === 'pass').map((r) => `${r.id} also passes on the old code, so its scenario does not prove the change`));
  return { rows, problems };
}

const listFiles = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((f) => f.isFile() && /\.(?:png|jpe?g|webm|zip|json)$/i.test(f.name)).map((f) => path.join(f.parentPath, f.name)).sort().slice(0, 40);

function summary(commit, item, result, files, dir) {
  const cell = (text) => String(text).replace(/\|/g, '\\|');
  return `# E2E, written by gatecrew and not by an agent

Commit: ${commit}
Old code: ${item.base}
Result: ${result.error ? `NO RESULT (${result.error})` : result.problems.length ? 'FAIL' : 'PASS'}
${result.problems.map((p) => `- ${p}\n`).join('')}
| Criterion | Scenarios | Now | On the old code |
|---|---|---|---|
${result.rows.map((r) => `| ${r.id}${r.keep ? ' (existing behaviour)' : ''} | ${cell(r.scenarios.join('; ')) || '-'} | ${r.now} | ${r.before ?? 'not run'}${r.beforeMessage ? `: ${cell(r.beforeMessage)}` : ''} |`).join('\n')}

Files in ${dir}:
${files.map((f) => `- ${path.relative(dir, f)}`).join('\n') || '- none besides the logs'}
`;
}

// The tool runs the scenarios and decides; an agent's claim is not evidence.
export async function runE2e(store, id) {
  const config = store.config();
  if (!config.e2e.command) fail('No E2E command. Set one with: gatecrew init --e2e "...".');
  const unlock = testLock();
  try {
    let commit;
    let marked;
    const { item, token } = reserve(store, id, { kind: 'e2e' }, (current) => {
      if (current.step !== 'test') fail(`${id} is at step ${current.step}; E2E is recorded at step test.`);
      requireFresh(store, current);
      if (!isClean(current)) fail(`Uncommitted files in ${current.worktree}. The run would not be about a commit.`);
      commit = head(current);
      const last = current.tests.at(-1);
      if (last?.head !== commit || last.code !== 0) fail(`Run "gatecrew test ${id}" first; E2E follows a passing suite.`);
      marked = e2eCriteria(readText(store.file(id, 'plan.md')));
      if (!marked.length) fail('The plan marks no criterion with [e2e].');
      current.e2e = null;
    });
    const dir = store.file(id, path.join('e2e', commit.slice(0, 8)));
    let result;
    let files = [];
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      const current = await runIn(item.worktree, path.join(dir, 'now'), { store, config, commandLine: config.e2e.command });
      const error = problemOf(current, path.join(dir, 'now'));
      result = error ? { rows: [], problems: [], error } : judgeE2e(marked, current, null);
      if (!error && !result.problems.length && marked.some((c) => c.mark === 'e2e')) {
        result = judgeE2e(marked, current, await onOldCode(store, item, commit, path.join(dir, 'old-code'), config));
      }
      files = listFiles(dir);
    } catch (error) {
      result = { rows: [], problems: [], error: error.message };
    }
    writeAtomic(store.file(id, 'e2e.md'), summary(commit, item, result, files, dir));
    let changed = false;
    store.update(id, (current) => {
      if (!release(current, token)) { changed = true; return; }
      changed = head(current) !== commit || !isClean(current);
      if (changed) return;
      current.e2e = { head: commit, ok: !result.error && !result.problems.length, error: result.error ?? null, problems: result.problems, rows: result.rows, files: files.map((f) => path.relative(store.dir, f)), at: now() };
    });
    if (changed) fail(`The work tree changed during the E2E run, so the result does not count. Send its output to $E2E_OUT, or let git ignore it. Check "git status" in ${item.worktree}.`);
    return { ...store.load(id).e2e, report: store.file(id, 'e2e.md') };
  } finally { unlock(); }
}
