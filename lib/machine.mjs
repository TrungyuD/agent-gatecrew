import path from 'node:path';
import crypto from 'node:crypto';
import { createWorktree, head, isClean } from './store.mjs';
import { describe, readUpdates } from './connect.mjs';
import { alive, fail, firstLine, now, readText, run, sha } from './util.mjs';

export const STEPS = ['clarify', 'brainstorm', 'plan', 'plan-gate', 'plan-approval', 'code', 'test', 'code-gate', 'fix', 'qa', 'final-gate', 'deliver', 'sync', 'done'];
export const GATE_STEPS = { plan: 'plan-gate', code: 'code-gate', final: 'final-gate' };

export const reviewDir = (store, id, gate, n) => store.file(id, path.join('reviews', `${gate}-${n}`));
export const digestOf = (brief, plan) => sha(JSON.stringify([brief, plan]));
export const planDigest = (store, item) => digestOf(readText(store.file(item.id, 'brief.md')), readText(store.file(item.id, 'plan.md')));
const qaDigest = (store, item) => sha(readText(store.file(item.id, 'qa.md')));
const missingHeadings = (text, names) => names.filter((name) => !new RegExp(`^ {0,3}#{1,4}\\s+${name}\\b`, 'im').test(text));

function move(item, to, note) {
  item.history.push({ at: now(), from: item.step, to, note });
  item.step = to;
}
function countRefusal(store, item, key) {
  item.rounds[key] = (item.rounds[key] ?? 0) + 1;
  if (item.rounds[key] >= store.config().maxRounds) {
    item.blocked = { key, rounds: item.rounds[key], at: now(), reason: `${key} was refused ${item.rounds[key]} times` };
  }
}
export function recordVerdict(store, item, gate, result) {
  item.gates[gate] = result;
  if (result.verdict === 'REJECT') countRefusal(store, item, gate);
  if (result.verdict === 'APPROVE') item.rounds[gate] = 0;
}

// A run without a verdict never replaces a refusal, whose findings still need answers. It does count as
// the latest attempt, so the version it was about has not passed.
export function recordFailedReview(item, gate, entry) {
  const last = item.gates[gate];
  if (last?.verdict === 'REJECT') Object.assign(last, { error: entry.error, attempted: entry.subject });
  else item.gates[gate] = entry;
}

// A review, test run or delivery reserves the item. Nothing else moves it meanwhile.
export const isRunning = (item) => Boolean(item.running && alive(item.running.pid));
export const isDelivering = (item) => item.running?.kind === 'deliver' && isRunning(item);
const jobName = (job) => (job.kind === 'review' ? `${job.gate} review` : { test: 'test run', e2e: 'E2E run' }[job.kind] ?? 'delivery');
// A job that died leaves no result, and also voids the earlier pass it was meant to replace.
function settle(item) {
  const job = item.running;
  if (!job) return;
  if (isRunning(item)) fail(`A ${jobName(job)} is running (process ${job.pid}). Wait for it.`);
  if (job.kind === 'test') item.tests = [];
  if (job.kind === 'e2e') item.e2e = null;
  if (job.kind === 'review') recordFailedReview(item, job.gate, { error: 'the last review was interrupted', n: job.n, subject: job.subject });
  item.running = null;
}
export function reserve(store, id, job, check) {
  const token = crypto.randomBytes(8).toString('hex');
  const item = store.update(id, (current) => {
    settle(current);
    Object.assign(job, check(current));
    current.running = { ...job, pid: process.pid, token, at: now() };
  });
  return { item, token };
}
// False when another run took the reservation over, for example because this process was believed dead.
export function release(item, token) {
  if (item.running?.token !== token) return false;
  item.running = null;
  return true;
}

// The step to return to when evidence is about something other than the current plan and commit.
export function staleStep(store, item) {
  const at = STEPS.indexOf(item.step);
  if (at < STEPS.indexOf('code') || ['sync', 'done'].includes(item.step)) return null;
  if (planDigest(store, item) !== item.planSubject) return 'plan';
  if (!['code-gate', 'qa', 'final-gate', 'deliver'].includes(item.step)) return null;
  const commit = head(item);
  const test = item.tests.at(-1);
  if (test?.head !== commit || test.code !== 0) return 'test';
  if (item.e2e?.head !== commit || !item.e2e.ok) {
    if (e2eCriteria(readText(store.file(item.id, 'plan.md'))).length) return 'test';
  }
  if (item.step === 'code-gate') return null;
  if (item.gates.code?.verdict !== 'APPROVE' || item.gates.code.subject !== commit) return 'code-gate';
  if (item.step === 'qa') return null;
  if (item.qa?.verdict !== 'PASS' || item.qa.commit !== commit || item.qa.digest !== qaDigest(store, item)) return 'qa';
  if (item.step === 'final-gate') return null;
  const final = item.gates.final;
  return final?.verdict === 'APPROVE' && !final.provisional && final.subject === commit ? null : 'final-gate';
}
export function requireFresh(store, item) {
  const back = staleStep(store, item);
  if (back) fail(`The plan, the commit or the QA report changed, so earlier evidence no longer counts. Run "gatecrew advance ${item.id}" to go back to ${back}.`);
}
function backToPlan(item, note) {
  if (item.worktree) item.revised = true;
  if (item.pr) item.earlierPrs = [...(item.earlierPrs ?? []), item.pr];
  Object.assign(item, { gates: {}, tests: [], e2e: null, qa: null, planSubject: null, running: null, pr: null, updates: null });
  move(item, 'plan', note);
}

export function requireTriage(store, item, gate) {
  const file = path.join(reviewDir(store, item.id, gate, item.gates[gate].n), 'triage.md');
  if (!readText(file).trim()) fail(`The lead must check each finding first and write ${file}: accepted, or dismissed with the reason.`);
}
// Returns true on approval. A refusal moves the item to the step that repairs it.
function passGate(store, item, gate, repairStep) {
  const result = item.gates[gate];
  if (!result?.verdict) fail(`No ${gate} verdict yet${result?.error ? ` (${result.error})` : ''}. Run "gatecrew review ${item.id} ${gate}".`);
  const subject = gate === 'plan' ? planDigest(store, item) : head(item);
  if (result.subject !== subject) fail(`The last ${gate} review is about an older version. Run "gatecrew review ${item.id} ${gate}" again.`);
  if (result.verdict === 'REJECT') {
    requireTriage(store, item, gate);
    if (repairStep === 'fix') item.fixFrom = result.subject;
    move(item, repairStep, `${gate} review ${result.n}: REJECT`);
    return false;
  }
  if (gate === 'final' && result.provisional) fail('The final gate needs its own reviewer; a provisional approval does not count.');
  return true;
}
function requireCommit(item, since, what) {
  if (!isClean(item)) fail(`Uncommitted files in ${item.worktree}. Commit them first.`);
  if (head(item) === since) fail(`No new commit since ${what}.`);
}

// --- Approvals -------------------------------------------------------------
export function deliverySnapshot(store, item) {
  const config = store.config();
  requireFresh(store, item);
  const text = readText(store.file(item.id, 'pr.md')).replace(/\r\n/g, '\n');
  const title = firstLine(text).replace(/^#+\s*/, '').trim();
  const body = text.split('\n').slice(1).join('\n').trim();
  if (!title) fail(`Write ${store.file(item.id, 'pr.md')} first: line 1 is the title, the rest is the body.`);
  const { url, repo } = store.destination();
  const updates = updatesText(store, item);
  const snapshot = { commit: head(item), remote: config.remote, url, repo, branch: item.branch, base: item.baseBranch, title, body, updates };
  return { ...snapshot, digest: sha(JSON.stringify(snapshot)) };
}
// Comments, status changes and wiki edits planned for after the delivery. They are approved together with it.
export const updatesText = (store, item) => {
  const text = readText(store.file(item.id, 'updates.md')).trim();
  readUpdates(text);
  return text;
};
// The user is told the result stays on this branch, so the branch must hold the reviewed commit.
function branchHead(item) {
  const commit = head(item);
  const found = run('git', ['-C', item.worktree, 'rev-parse', '--verify', '--quiet', `refs/heads/${item.branch}`]).out.trim();
  if (found !== commit) fail(`Branch ${item.branch} is at ${found.slice(0, 8) || 'no commit'}, but the reviewed commit is ${commit.slice(0, 8)}. Bring the branch to that commit first.`);
  return commit;
}
const SUBJECTS = {
  plan: { steps: ['plan-approval'], of: planDigest },
  continue: { of: (store, item) => (item.blocked ? sha(JSON.stringify(item.blocked)) : fail(`${item.id} is not blocked.`)) },
  deliver: { steps: ['deliver'], of: (store, item) => deliverySnapshot(store, item).digest },
  finish: { steps: ['deliver'], of: (store, item) => {
    requireFresh(store, item);
    const updates = updatesText(store, item);
    if (updates.includes('{pr}')) fail('updates.md mentions {pr}, but there is no pull request when the work stays local. Reword it.');
    return sha(JSON.stringify([branchHead(item), updates]));
  } },
  drop: { of: (store, item) => item.id },
};
export const APPROVALS = Object.keys(SUBJECTS);
// The history length makes an approval belong to one visit to the step. Going back and returning needs a new one.
export const bindToVisit = (item, kind, digest) => sha([kind, item.history.length, digest].join(':'));
export function approvalSubject(store, item, kind) {
  const entry = Object.hasOwn(SUBJECTS, kind ?? '') ? SUBJECTS[kind] : fail(`Approval kind is one of: ${APPROVALS.join(', ')}.`);
  if (item.step === 'done') fail(`${item.id} is done.`);
  if (entry.steps && !entry.steps.includes(item.step)) fail(`"${kind}" is asked at step ${entry.steps.join(' or ')}; ${item.id} is at ${item.step}.`);
  return bindToVisit(item, kind, entry.of(store, item));
}
export function findApproval(store, item, kind, subject = approvalSubject(store, item, kind)) {
  const entries = store.lines(item.id, 'approvals.jsonl');
  const at = entries.findLastIndex((a) => a.kind === kind && a.subject === subject);
  if (!entries[at]?.approved) return null;
  // Pushing and keeping the work local exclude each other: the user's latest choice counts.
  const other = { deliver: 'finish', finish: 'deliver' }[kind];
  return entries.slice(at + 1).some((a) => a.kind === other && a.approved) ? null : entries[at];
}
// The history says how the approval arrived, so a command is never shown as the user's answer.
export const how = (approval) => (approval.via === 'question' ? 'user answered the question' : 'by the gatecrew approve command');

// --- Clarify ---------------------------------------------------------------
// What was asked and what was assumed. Written in the brief, so the plan reviewer reads it too.
export function readClarified(brief) {
  const lines = brief.split(/\r?\n/);
  const start = lines.findIndex((line) => /^ {0,3}#{1,4}\s+Clarified\b/i.test(line));
  if (start < 0) fail('brief.md needs the heading "Clarified": what you asked, what the user answered, and what you assumed.');
  const level = lines[start].match(/#+/)[0].length;
  const after = lines.slice(start + 1);
  const next = after.findIndex((line) => (line.match(/^ {0,3}(#{1,6})\s/)?.[1].length ?? 9) <= level);
  const section = next < 0 ? after : after.slice(0, next);
  const pick = (pattern) => section.flatMap((line) => line.match(pattern)?.[1].trim() ?? []);
  const questions = pick(/^\s*[-*]\s*Q\d*:\s*(\S.*)$/i);
  const open = questions.find((text) => !/->\s*\S/.test(text));
  if (open) fail(`"Clarified" has a question without an answer: "${open.slice(0, 80)}". Write "- Q: ... -> what the user answered".`);
  if (!questions.length && !pick(/^\s*(?:[-*]\s*)?No questions:\s*(\S.{4,})$/i).length) fail('Under "Clarified", write each question as "- Q: ... -> the answer", or "No questions: <why the request is clear>".');
  const assumptions = pick(/^\s*[-*]\s*Assumed:\s*(\S.*)$/i).map((text) => text.replace(/\.$/, ''));
  if (!assumptions.length && !section.some((line) => /^\s*(?:[-*]\s*)?No assumptions\b/i.test(line))) fail('Under "Clarified", write each choice you made for the user as "- Assumed: ...", or "No assumptions".');
  return { questions, assumptions };
}

// --- Quality evidence ------------------------------------------------------
// The numbered list under "Acceptance criteria", down to the next heading of the same or a higher level.
export const criteria = (planText) => readCriteria(planText).map((c) => c.id);
// "- AC1 [e2e]: ..." is new behaviour a scenario must prove; "[e2e-keep]" is existing behaviour that must survive.
export const e2eCriteria = (planText) => readCriteria(planText).filter((c) => c.mark);
function readCriteria(planText) {
  const lines = planText.split(/\r?\n/);
  let fence = null;
  const plain = lines.map((line) => {
    const mark = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (!mark) return !fence;
    if (!fence) fence = mark;
    else if (mark.startsWith(fence)) fence = null;
    return false;
  });
  const levelOf = (i) => (plain[i] && lines[i].match(/^ {0,3}(#{1,6})\s/)?.[1].length) || 0;
  const starts = lines.flatMap((line, i) => (levelOf(i) && /^[ #]+\s*Acceptance criteria\b/i.test(line) ? [i] : []));
  if (!starts.length) return [];
  if (starts.length > 1) fail(`plan.md has more than one "Acceptance criteria" heading, at lines ${starts.map((i) => i + 1).join(', ')}. Put all criteria under one; use subheadings with other names.`);
  const [start] = starts;
  const next = lines.findIndex((_, i) => i > start && levelOf(i) && levelOf(i) <= levelOf(start));
  const end = next < 0 ? lines.length : next;
  const found = criteriaIn(lines.slice(start + 1, end), start);
  const ids = found.map((c) => c.id);
  // Whatever the layout, a criterion written anywhere else must not go unchecked.
  lines.forEach((line, i) => {
    const id = plain[i] && (i < start || i >= end) && line.match(CRITERION)?.[1];
    if (id && !ids.includes(id)) fail(`plan.md line ${i + 1} defines ${id} outside the "Acceptance criteria" section. Move it there.`);
  });
  return found;
}
const CRITERION = /^\s*(?:[-*+]|\d+[.)])?\s*\**(AC\d+)(?:\s*\[(e2e(?:-keep)?)\])?\**\s*[:.]/;
function criteriaIn(section, start) {
  return section.flatMap((line, i) => {
    const [, id, mark = null] = line.match(CRITERION) ?? [];
    // A criterion in another form must not drop out silently. Indented detail under a criterion is fine.
    if (!id && (/^(?:[-*+]|\d+[.)])\s/.test(line) || /^[\s|>*_`[(+\-\d.)]*AC[\s_-]*\d+/i.test(line))) {
      fail(`plan.md line ${start + i + 2} is not a numbered criterion. Write "- AC1: ...": ${line.trim().slice(0, 80)}`);
    }
    return id ? { id, mark } : [];
  });
}
export function requirePlanShape(text, { e2e }) {
  const missing = missingHeadings(text, ['Acceptance criteria', 'Reject criteria', 'Out of scope']);
  if (missing.length) fail(`plan.md needs these headings: ${missing.join(', ')}.`);
  const ids = criteria(text);
  if (!ids.length) fail('Number each acceptance criterion in plan.md, one per line: "- AC1: ...", "- AC2: ...".');
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice) fail(`plan.md defines ${twice} twice.`);
  const marked = e2eCriteria(text).length;
  if (marked && !e2e.command) fail('The plan marks criteria with [e2e], but this project has no E2E command. Set one with: gatecrew init --e2e "...".');
  if (!marked && e2e.command && !/^E2E: not needed - \S.{4,}/m.test(text)) {
    fail('This project has E2E. Mark the criteria a user can see, "- AC1 [e2e]: ...", or add the line "E2E: not needed - <reason>".');
  }
}
export function readQa(text, expected, plan) {
  if (!expected.length) fail('plan.md lists no acceptance criteria.');
  const lines = text.split(/\r?\n/);
  const verdict = lines[0].trim();
  if (!['PASS', 'FAIL'].includes(verdict)) fail('Line 1 of qa.md must be exactly PASS or FAIL.');
  const commit = lines[1]?.match(/^Commit:\s*([0-9a-f]{8,40})\s*$/)?.[1] ?? fail('Line 2 of qa.md must be "Commit: <hash>" of the tested commit.');
  if (lines[2]?.trim() !== `Plan: ${plan}`) fail(`Line 3 of qa.md must be "Plan: ${plan}": the report is about one version of the plan.`);
  if (verdict === 'PASS') {
    for (const id of expected) {
      const results = lines.flatMap((line) => line.match(new RegExp(`^\\s*[-*]?\\s*${id}:\\s*(PASS|FAIL)\\b(.*)$`)) ?? []);
      if (results[1] !== 'PASS' || lines.some((line) => new RegExp(`^\\s*[-*]?\\s*${id}:\\s*FAIL\\b`).test(line))) fail(`qa.md has no passing result for ${id}. Write "- ${id}: PASS - what was run and seen".`);
      if (results[2].replace(/[\s\-–—:.]/g, '').length < 3) fail(`qa.md gives no evidence for ${id}.`);
    }
    // A suite that stays green when the change is broken proves nothing.
    if (!lines.some((line) => /^\s*[-*]?\s*Mutation:\s*\S.{9,}/.test(line))) fail('qa.md needs a line "- Mutation: <what was broken in a scratch copy> -> <which test failed>", or "- Mutation: not possible, <reason>".');
  }
  return { verdict, commit };
}

// The approval covered the updates in the same digest, so this copy is what the user saw.
function finish(store, item, note) {
  const updates = readUpdates(updatesText(store, item));
  item.updates = updates.length ? updates.map((update) => ({ ...update, result: null })) : null;
  move(item, updates.length ? 'sync' : 'done', note);
}

// The evidence each step must leave behind. A rule throws when it is missing, else moves the item.
const RULES = {
  clarify(store, item) {
    const { questions, assumptions } = readClarified(readText(store.file(item.id, 'brief.md')));
    if (!['local', 'github'].includes(item.source.type) && !readText(store.file(item.id, 'source.md')).trim()) {
      fail(`This item comes from ${item.source.type}. Read ${item.source.key ?? item.source.url} and the pages it links to, and save what matters in ${store.file(item.id, 'source.md')}.`);
    }
    move(item, 'brainstorm', `${questions.length} question${questions.length === 1 ? '' : 's'} answered, ${assumptions.length} assumed`);
  },
  brainstorm(store, item) {
    readClarified(readText(store.file(item.id, 'brief.md')));
    const missing = missingHeadings(readText(store.file(item.id, 'brief.md')), ['Outcome', 'Constraints', 'Non-goals', 'Acceptance criteria']);
    if (missing.length) fail(`brief.md needs these headings: ${missing.join(', ')}.`);
    move(item, 'plan', 'brief ready');
  },
  plan(store, item) {
    const text = readText(store.file(item.id, 'plan.md'));
    requirePlanShape(text, store.config());
    if (item.gates.plan?.verdict === 'REJECT' && item.gates.plan.subject === planDigest(store, item)) fail('plan.md has not changed since it was refused.');
    move(item, 'plan-gate', 'plan ready');
  },
  'plan-gate'(store, item) {
    if (passGate(store, item, 'plan', 'plan')) move(item, 'plan-approval', 'plan review approved');
  },
  'plan-approval'(store, item) {
    const digest = planDigest(store, item);
    if (item.gates.plan.subject !== digest) return move(item, 'plan', 'plan changed after its review');
    const approval = findApproval(store, item, 'plan') ?? fail(`The user has not approved this version of the plan. Run "gatecrew ask ${item.id} plan".`);
    if (!item.worktree) Object.assign(item, createWorktree(store, item));
    item.planSubject = digest;
    return move(item, 'code', `plan approved: ${how(approval)}`);
  },
  code(store, item) {
    // After a revised plan the existing commits may already be right; tests and reviews start over anyway.
    requireCommit(item, item.base, 'the item began');
    move(item, 'test', item.revised ? 'code ready for the revised plan' : 'code committed');
    item.revised = false;
  },
  test(store, item) {
    const last = item.tests.at(-1);
    if (last?.head !== head(item)) fail(`No test run at the current commit. Run "gatecrew test ${item.id}".`);
    if (last.code !== 0) {
      countRefusal(store, item, 'test');
      item.fixFrom = last.head;
      return move(item, 'fix', `tests failed (exit ${last.code})`);
    }
    item.rounds.test = 0;
    if (e2eCriteria(readText(store.file(item.id, 'plan.md'))).length) {
      if (item.e2e?.head !== last.head) fail(`The plan asks for E2E. Run "gatecrew e2e ${item.id}".`);
      if (item.e2e.error) fail(`E2E gave no result: ${item.e2e.error}. Repair the setup and run "gatecrew e2e ${item.id}" again.`);
      if (!item.e2e.ok) {
        countRefusal(store, item, 'e2e');
        item.fixFrom = last.head;
        return move(item, 'fix', `E2E failed: ${item.e2e.problems[0]}`);
      }
      item.rounds.e2e = 0;
      return move(item, 'code-gate', 'tests and E2E passed');
    }
    return move(item, 'code-gate', 'tests passed');
  },
  'code-gate'(store, item) {
    if (passGate(store, item, 'code', 'fix')) move(item, 'qa', item.gates.code.provisional ? 'code review approved provisionally' : 'code review approved');
  },
  fix(store, item) {
    requireCommit(item, item.fixFrom, 'the failure');
    const from = item.fixFrom.slice(0, 8);
    if (!readText(store.file(item.id, 'fixes.md')).includes(from)) fail(`fixes.md needs an entry that names commit ${from}, the root cause and the proof.`);
    move(item, 'test', 'fix committed');
  },
  qa(store, item) {
    const commit = head(item);
    const text = readText(store.file(item.id, 'qa.md'));
    const report = readQa(text, criteria(readText(store.file(item.id, 'plan.md'))), item.planSubject);
    if (!commit.startsWith(report.commit)) fail(`qa.md is about commit ${report.commit}, but the current commit is ${commit.slice(0, 8)}.`);
    if (!isClean(item)) fail(`QA left uncommitted files in ${item.worktree}.`);
    if (report.verdict === 'FAIL') {
      countRefusal(store, item, 'qa');
      item.fixFrom = commit;
      return move(item, 'fix', 'QA failed');
    }
    const ui = item.gates.ui;
    if ([ui?.subject, ui?.attempted].includes(commit) && ui.verdict !== 'APPROVE') fail(`The browser check did not pass${ui.error ? ` (${ui.error})` : ''}.`);
    item.rounds.qa = 0;
    item.qa = { verdict: 'PASS', commit, digest: sha(text), at: now() };
    // The final reviewer reads the QA report, so an earlier approval was about another report.
    if (item.gates.final?.verdict === 'APPROVE') delete item.gates.final;
    return move(item, 'final-gate', 'QA passed');
  },
  'final-gate'(store, item) {
    if (passGate(store, item, 'final', 'fix')) move(item, 'deliver', 'final review approved');
  },
  deliver(store, item) {
    // Only a delivery made during this visit, with this commit and text, completes the item.
    if (item.pr && item.pr.subject === approvalSubject(store, item, 'deliver')) return finish(store, item, `pull request ${item.pr.url}, push approved: ${item.pr.approved}`);
    const approval = findApproval(store, item, 'finish') ?? fail(`Run "gatecrew deliver ${item.id}" for a pull request, or ask the user to keep it local: "gatecrew ask ${item.id} finish".`);
    if (!isClean(item)) fail(`Uncommitted files in ${item.worktree}.`);
    return finish(store, item, `kept on local branch ${item.branch}: ${how(approval)}`);
  },
  sync(store, item) {
    const open = item.updates.filter((update) => !update.result);
    if (open.length) fail(`Not reported yet: ${describe(open)}. Run "gatecrew sync ${item.id}", make each update, then "gatecrew synced ${item.id} <n>".`);
    const failed = item.updates.filter((update) => update.result.failed);
    move(item, 'done', failed.length ? `updates not made: ${describe(failed)}` : 'updates made');
  },
  done() { fail('This item is done.'); },
};

export function advance(store, id) {
  return store.update(id, (item) => {
    settle(item);
    if (item.blocked) {
      const approval = findApproval(store, item, 'continue') ?? fail(`Blocked: ${item.blocked.reason}. The user decides: "gatecrew ask ${id} continue".`);
      item.rounds[item.blocked.key] = 0;
      item.blocked = null;
      // Only the block is lifted here: the lead still chooses between a repair and a fresh review.
      return move(item, item.step, `more rounds allowed: ${how(approval)}`);
    }
    const back = staleStep(store, item);
    if (back === 'plan') return backToPlan(item, 'plan.md changed after its approval');
    if (back) return move(item, back, 'the commit or the QA report changed, so earlier evidence no longer counts');
    return RULES[item.step](store, item);
  });
}

// A change of scope goes back to the plan and starts all evidence over.
export function revise(store, id, reason, { risk } = {}) {
  if (risk !== undefined && risk !== 'high') fail('A revision can only raise the risk: --risk high.');
  if (!reason?.trim()) fail('Give the reason: gatecrew revise <id> "why".');
  return store.update(id, (item) => {
    settle(item);
    if (['clarify', 'brainstorm'].includes(item.step) && risk) {
      item.risk = risk;
      return move(item, item.step, `risk raised to high: ${reason.trim()}`);
    }
    if (['clarify', 'brainstorm', 'done'].includes(item.step)) fail(`Nothing to revise at step ${item.step}.`);
    const raised = risk && item.risk !== risk;
    if (raised) item.risk = risk;
    backToPlan(item, `revised${raised ? ', risk raised to high' : ''}: ${reason.trim()}`);
  });
}
export function drop(store, id) {
  return store.update(id, (item) => {
    settle(item);
    const approval = findApproval(store, item, 'drop') ?? fail(`The user has not agreed to drop this item. Run "gatecrew ask ${id} drop".`);
    item.dropped = true;
    item.blocked = null;
    move(item, 'done', `dropped, files and branch kept: ${how(approval)}`);
  });
}

export const NEXT = {
  clarify: 'Read the source and the code, ask the user what changes the result, write "Clarified" in brief.md, then advance.',
  brainstorm: 'Settle the approach and finish brief.md, then advance.',
  plan: 'Write or correct plan.md, then advance.',
  'plan-gate': 'Run the plan review. On REJECT check each finding and write triage.md. Then advance.',
  'plan-approval': 'Ask the user to approve the plan, then advance.',
  code: 'Implement the plan in the worktree and commit, then advance.',
  test: 'Run "gatecrew test", and "gatecrew e2e" when the plan marks criteria with [e2e]. Then advance.',
  'code-gate': 'Run the code review. On REJECT check each finding and write triage.md. Then advance.',
  fix: 'Prove the root cause, fix, commit, add an entry to fixes.md, then advance.',
  qa: 'An agent that did not write the code checks every criterion and writes qa.md, then advance.',
  'final-gate': 'Run the final review. On REJECT check each finding and write triage.md. Then advance.',
  deliver: 'Write pr.md, and updates.md for a ticket or wiki, ask the user to approve the pull request, or to keep the work local.',
  sync: 'Make each approved update with the connected MCP tools and report it with "gatecrew synced", then advance.',
  done: 'Nothing left to do.',
};

// Shown to the user on the dashboard.
export function waitingFor(item) {
  if (item.step === 'done') return null;
  if (item.blocked) return `Your decision whether to go on: ${item.blocked.key} was refused ${item.blocked.rounds} times`;
  if (item.step === 'plan-approval') return 'Your approval of the plan';
  if (item.step === 'deliver') return 'Your approval to push and open a pull request, or to keep it local';
  const gate = Object.keys(GATE_STEPS).find((name) => GATE_STEPS[name] === item.step);
  const result = gate && item.gates[gate];
  if (result?.error) return `The reviewer failed and needs attention: ${result.error}`;
  return null;
}
