import { parseArgs } from 'node:util';
import { Store, findRoot } from './store.mjs';
import { NEXT, advance, drop, revise, waitingFor } from './machine.mjs';
import { approveByCommand, artifactLink, beginShare, brief, cancelShare, deliver, loadIssue, pendingUpdates, question, reportUpdate, runTests, saveArtifactLink } from './actions.mjs';
import { writeDashboard, writeShare } from './dashboard.mjs';
import { review, uiCheck } from './review.mjs';
import { runE2e } from './e2e.mjs';
import { GatecrewError, fail, run, writeAtomic } from './util.mjs';

const HELP = `gatecrew: state and gates for Gatecrew

  gatecrew init [--test "npm test"] [--e2e "npx playwright test"]   set up this project
  gatecrew new "title" [--risk high]          create a local item
  gatecrew new --issue 12 [--risk high]       create an item from a GitHub issue
  gatecrew new "title" --from jira --ticket PROJ-12 [--url U]     create an item from a ticket or page read through MCP
  gatecrew status [id]                        where things stand and what comes next
  gatecrew resume [id]                        everything a fresh session needs, as JSON
  gatecrew use <id>                           make an item the active one
  gatecrew advance <id>                       next step, if the evidence is there
  gatecrew revise <id> "reason" [--risk high]  back to the plan after a change of scope
  gatecrew test <id>                          run the tests and record the exit code
  gatecrew e2e <id>                           run the scenarios on the change and on the old code
  gatecrew review <id> plan|code|final [--focus "..."]
  gatecrew ui <id> --url http://localhost:3000       browser check during QA
  gatecrew ask <id> plan|continue|deliver|finish|drop     what to show the user and the question, as JSON
  gatecrew approve <id> <kind> <code>         approve by hand what "gatecrew ask" showed (the user types this, not an agent)
  gatecrew deliver <id> [--dry-run]           push and open the pull request, once approved
  gatecrew sync <id>                          the approved ticket, wiki and chat updates still to make, as JSON
  gatecrew synced <id> <n> [--url U | --failed "why"]     report one of them
  gatecrew drop <id>                          close an item unfinished, once the user agrees
  gatecrew dashboard                          rebuild and print the dashboard path
  gatecrew share-file                         write the page that may be shared, print its path and link
  gatecrew share-begin                        reserve the first artifact, or print the existing link
  gatecrew share-cancel                       release a reservation when no artifact was created
  gatecrew share-link --slug S --url U        remember this project's one artifact link
  gatecrew doctor                             check the tools this workflow needs`;

function show(item) {
  const wait = waitingFor(item);
  return `${item.id}  ${item.title}\n  risk: ${item.risk}\n  step: ${item.step}${item.blocked ? '  BLOCKED' : ''}\n  next: ${item.blocked ? `${item.blocked.reason}; ask the user` : NEXT[item.step]}${item.step === 'qa' ? `\n  qa.md line 3: Plan: ${item.planSubject}` : ''}${wait ? `\n  waiting: ${wait}` : ''}`;
}

export async function main(argv, { cwd = process.cwd(), print = console.log } = {}) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      risk: { type: 'string' }, issue: { type: 'string' }, test: { type: 'string' }, e2e: { type: 'string' }, focus: { type: 'string' },
      from: { type: 'string' }, ticket: { type: 'string' }, failed: { type: 'string' },
      slug: { type: 'string' }, url: { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, id, ...rest] = positionals;
  if (!command || values.help) return print(HELP);
  if (command === 'init') {
    const store = Store.init(cwd, { testCommand: values.test, e2eCommand: values.e2e });
    writeDashboard(store);
    return print(`Ready: ${store.dir}\nTest command: ${store.config().testCommand ?? '(not set: gatecrew init --test "...")'}\nE2E command: ${store.config().e2e.command ?? '(none)'}`);
  }
  if (command === 'doctor') {
    for (const [name, args] of [['git', ['--version']], ['codex', ['--version']], ['agy', ['--version']], ['gh', ['--version']], ['ak', ['--version']], ['agent-browser', ['--version']]]) {
      const result = run(name, args);
      print(`${name}: ${result.code === 0 ? result.out.trim().split('\n')[0] : 'not found'}`);
    }
    const root = findRoot(cwd);
    if (root) {
      const methods = new Store(root).methods();
      print(`method skills: ${Object.entries(methods).map(([role, name]) => `${role} ${name}`).join(', ') || 'none installed'}`);
      const { tickets, docs, notify, guardWrites } = new Store(root).config().connectors;
      print(`connectors: tickets ${tickets ?? '(any)'}, docs ${docs.join(' ') || '(any)'}, notify ${notify.join(' ') || '(none)'}, writes ${guardWrites ? 'wait for approval' : 'not guarded'}`);
    }
    return print(`agent teams: ${process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS === '1' ? 'on' : 'off (set CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1 so agents can message each other)'}`);
  }

  const store = Store.open(cwd);
  const target = () => id ?? store.active() ?? fail('Give an item id.');
  const commands = {
    new() {
      const issue = values.issue ? loadIssue(store, values.issue) : null;
      if (!values.from && (values.ticket || values.url)) fail('Say where it comes from: --from jira, linear, confluence, notion, ...');
      if (values.from && issue) fail('Use --issue or --from, not both.');
      const from = values.from ? { type: values.from, key: values.ticket, url: values.url } : null;
      const item = store.create({ title: id ?? issue?.title, risk: values.risk, issue, from });
      if (issue) writeAtomic(store.file(item.id, 'issue.md'), `# ${issue.title}\n\n${issue.url}\n\n${issue.body ?? ''}\n`);
      print(show(item));
      print(`  files: ${store.itemDir(item.id)}`);
    },
    status() {
      const ids = id ? [id] : store.ids();
      print(ids.map((each) => show(store.load(each))).join('\n\n') || 'No items yet.');
    },
    resume() {
      const item = target();
      store.setActive(item);
      print(JSON.stringify({ next: NEXT[store.load(item).step], ...brief(store, item) }, null, 2));
    },
    use() { store.setActive(target()); print(`Active: ${target()}`); },
    advance() { print(show(advance(store, target()))); },
    revise() { print(show(revise(store, id, rest[0], { risk: values.risk }))); },
    test() {
      const result = runTests(store, target());
      print(`exit ${result.code}\nlog: ${result.log}\n${result.out.split('\n').slice(-25).join('\n')}`);
      if (result.code !== 0) process.exitCode = 1;
    },
    async e2e() {
      const { ok, error, problems, report } = await runE2e(store, target());
      print(JSON.stringify({ ok, error, problems, report }, null, 2));
      if (!ok) process.exitCode = 1;
    },
    async review() {
      const item = await review(store, id, rest[0], { focus: values.focus });
      const { verdict, error, reviewer, model, n, provisional, primaryError, seconds } = store.lines(id, 'reviews.jsonl').at(-1);
      print(JSON.stringify({ verdict: verdict ?? null, error, reviewer, model, n, provisional, primaryError, seconds, report: verdict ? store.file(id, `reviews/${rest[0]}-${n}/report.md`) : null, blocked: item.blocked }, null, 2));
      if (!verdict) process.exitCode = 1;
    },
    async ui() {
      const { gates } = await uiCheck(store, id, values.url);
      print(JSON.stringify({ ...gates.ui, report: gates.ui.verdict ? store.file(id, `reviews/ui-${gates.ui.n}/report.md`) : null }, null, 2));
      if (gates.ui.verdict !== 'APPROVE') process.exitCode = 1;
    },
    ask() { print(JSON.stringify(question(store, id, rest[0]), null, 2)); },
    approve() {
      approveByCommand(store, id, rest[0], rest[1]);
      print(`Approved: ${id} ${rest[0]}`);
    },
    deliver() {
      const result = deliver(store, target(), { dryRun: values['dry-run'] });
      print(result.dryRun ? `${result.commands.join('\n')}\n\n${result.body}` : result.url);
    },
    sync() { print(JSON.stringify(pendingUpdates(store, target()), null, 2)); },
    synced() {
      const { service, target: what, action, result } = reportUpdate(store, id, rest[0], { url: values.url, failed: values.failed });
      print(`${service} ${what}: ${action}: ${result.failed ? `failed, ${result.failed}` : result.seen ? 'made' : 'reported as made, but no matching MCP call was seen'}`);
    },
    drop() { print(show(drop(store, id))); },
    dashboard() { print(writeDashboard(store)); },
    'share-file'() { print(JSON.stringify({ ...writeShare(store), link: artifactLink(store) }, null, 2)); },
    'share-begin'() { print(JSON.stringify(beginShare(store), null, 2)); },
    'share-cancel'() { cancelShare(store); print('Reservation released.'); },
    'share-link'() { print(saveArtifactLink(store, values).url); },
  };
  if (!Object.hasOwn(commands, command)) fail(`Unknown command "${command}". Run "gatecrew --help".`);
  try {
    return await commands[command]();
  } finally {
    // Failed commands can change state too, such as a review that ended in an error.
    writeDashboard(store);
  }
}

export async function runCli(argv) {
  try {
    await main(argv);
  } catch (error) {
    if (!(error instanceof GatecrewError) && !error.code?.startsWith?.('ERR_PARSE_ARGS')) throw error;
    console.error(`gatecrew: ${error.message}`);
    process.exitCode = 1;
  }
}
