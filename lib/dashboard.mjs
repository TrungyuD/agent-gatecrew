import path from 'node:path';
import { sha, writeAtomic } from './util.mjs';
import { STEPS, isRunning, waitingFor } from './machine.mjs';

export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const e = escapeHtml;
const time = (iso) => new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });

const STEP_NAMES = {
  clarify: 'Clarify', brainstorm: 'Brainstorm', plan: 'Plan', 'plan-gate': 'Plan review', 'plan-approval': 'Plan approval', code: 'Code', test: 'Test',
  'code-gate': 'Code review', fix: 'Fix', qa: 'QA', 'final-gate': 'Final gate', deliver: 'Deliver', sync: 'Sync', done: 'Done',
};
// "fix" is a detour, not a stage, so the track leaves it out and shows it at the code review.
// Titles are typed by people and may hold a local path. Paths can contain spaces, so the rest of the title goes too.
const withoutPaths = (text) => text.replace(/(^|[\s"'`(=:])(?:file:\/\/|~[\\/]|[A-Za-z]:[\\/]|\\\\|\/(?=\S)).*$/s, '$1[path]');
const TRACK = STEPS.filter((step) => step !== 'fix');
const GATE_NAMES = { plan: 'Plan', code: 'Code', final: 'Final gate' };

const CSS = `
:root{color-scheme:light dark;--bg:light-dark(#d5dbe0,#16191c);--card:light-dark(#fff,#22272b);--ink:light-dark(#0c0e10,#eef1f3);--soft:light-dark(#4a535b,#aab4bc);--line:light-dark(#b7c0c7,#3a4249);--red:light-dark(#c81e12,#ff6a5c);--onred:light-dark(#fff,#16191c)}
:root[data-theme=light]{color-scheme:light}:root[data-theme=dark]{color-scheme:dark}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 "Inter Tight",Inter,system-ui,sans-serif;overflow-x:clip}
header,main{max-width:1240px;margin:auto;padding:clamp(20px,3vw,40px) max(16px,3vw)}main{padding-top:0;display:grid;gap:16px}
h1{font-size:clamp(32px,5vw,52px);line-height:1.05;margin:0 0 8px;font-weight:600;text-wrap:balance}h2{font-size:22px;line-height:1.2;margin:0}h3{font-size:16px;margin:0 0 6px}
p{margin:0}.soft{color:var(--soft);font-size:14px}
article{background:var(--card);border-radius:10px;padding:clamp(16px,2.4vw,28px);display:grid;gap:18px}
.top{display:flex;flex-wrap:wrap;gap:6px 16px;align-items:baseline;justify-content:space-between}
.wait{background:var(--red);color:var(--onred);padding:12px 16px;border-radius:6px;font-weight:600}
ol.track{list-style:none;margin:0;padding:0;display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);gap:4px}
.track li{border-top:8px solid var(--line);padding-top:6px;font-size:13px;line-height:1.25;color:var(--soft)}
.track .past{border-color:var(--ink)}.track .now{border-color:var(--red);color:var(--ink);font-weight:600}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:20px 32px}
ul{list-style:none;margin:0;padding:0}ul li{padding:7px 0;border-top:1px solid var(--line);overflow-wrap:anywhere}
.log{max-height:260px;overflow:auto}
@media(max-width:760px){ol.track{grid-auto-flow:row;grid-auto-columns:auto}.track li{border-top:0;border-left:8px solid var(--line);padding:2px 0 2px 10px}}
`;

function gateLine(item, gate) {
  const result = item.gates[gate];
  if (item.running?.gate === gate && isRunning(item)) return `in review (round ${item.running.n})`;
  if (!result) return 'not reviewed';
  if (result.error && !result.verdict) return 'reviewer failed, no result yet';
  const verdict = result.verdict === 'APPROVE' ? (result.provisional ? 'provisionally approved' : 'approved') : 'refused';
  return `${verdict}, round ${result.n}, ${result.model}`;
}

function e2eLines(item, shared) {
  if (!item.e2e) return '';
  const { ok, error, rows, problems, files } = item.e2e;
  const result = error ? 'no result yet' : ok ? `passed, ${rows.length} criteria` : 'failed';
  const detail = shared ? '' : [error, ...problems].filter(Boolean).map((text) => `<br><span class="soft">${e(text)}</span>`).join('');
  const shots = shared ? [] : files.filter((f) => /\.(?:png|jpe?g|webm)$/i.test(f)).slice(0, 8);
  const links = shots.map((f) => `<a href="${e(f.split(path.sep).map(encodeURIComponent).join('/'))}">${e(path.basename(f))}</a>`).join(', ');
  return `<li>E2E: ${result}${detail}${links ? `<br>${links}` : ''}</li>`;
}

function updateLines(item) {
  return (item.updates ?? []).map(({ service, target, action, result }) => {
    const state = !result ? 'to do' : result.failed ? `failed, ${result.failed}` : result.seen ? 'made' : 'reported as made, not seen by the hook';
    return `<li>${e(service)} ${e(target)}: ${e(action)}: ${result?.url ? `<a href="${e(result.url)}">${e(state)}</a>` : e(state)}</li>`;
  }).join('');
}
function card(store, item, shared) {
  // Only items with approved updates pass through sync.
  const steps = TRACK.filter((step) => step !== 'sync' || item.updates);
  const at = steps.indexOf(item.step === 'fix' ? 'code-gate' : item.step);
  const track = steps.map((step, i) => {
    const state = i < at || item.step === 'done' ? 'past' : i === at ? 'now' : '';
    const label = item.step === 'fix' && step === 'code-gate' ? STEP_NAMES.fix : STEP_NAMES[step];
    return `<li class="${state}"${state === 'now' ? ' aria-current="step"' : ''}>${label}</li>`;
  }).join('');
  const wait = waitingFor(item);
  const test = item.tests.at(-1);
  const refusals = Object.entries(item.rounds).filter(([, n]) => n > 0).map(([key, n]) => `${key} ${n}`).join(', ') || 'none';
  const history = item.history.slice(-8).reverse().map((h) => `<li><span class="soft">${time(h.at)}</span> ${e(STEP_NAMES[h.to])}${shared ? '' : `: ${e(h.note)}`}</li>`).join('');
  const messages = shared ? [] : store.lines(item.id, 'messages.jsonl').slice(-30).reverse();
  return `<article>
<div class="top"><h2>${e(item.id)} ${e(shared ? withoutPaths(item.title) : item.title)}</h2><span class="soft">${item.dropped ? 'Abandoned, ' : ''}${item.risk === 'high' ? 'High risk, ' : ''}updated ${time(item.updatedAt)}</span></div>
${wait ? `<p class="wait">${e(shared ? 'Waiting for a decision by the owner' : wait)}</p>` : ''}
<ol class="track">${track}</ol>
<div class="cols">
<section><h3>Gates and tests</h3><ul>${Object.keys(GATE_NAMES).map((g) => `<li>${GATE_NAMES[g]}: ${e(gateLine(item, g))}</li>`).join('')}
<li>Latest test: ${test ? `${test.code === 0 ? 'passed' : 'failed'}, ${time(test.at)}` : 'not run'}</li>${e2eLines(item, shared)}<li>Refusals in a row: ${e(refusals)}</li>
${item.pr && /^https:\/\//.test(item.pr.url) ? `<li><a href="${e(item.pr.url)}">Pull request</a></li>` : ''}
${!shared && /^https?:\/\//.test(item.source?.url ?? '') ? `<li><a href="${e(item.source.url)}">Source: ${e(item.source.key ?? item.source.type)}</a></li>` : ''}${shared ? '' : updateLines(item)}</ul></section>
<section><h3>Recent steps</h3><ul>${history}</ul></section>
${shared ? '' : `<section><h3>Messages between agents</h3>${messages.length ? `<ul class="log">${messages.map((m) => `<li><b>${e(m.from)}</b> to <b>${e(m.to)}</b> <span class="soft">${time(m.at)}</span><br>${e(m.text)}</li>`).join('')}</ul>` : '<p class="soft">No messages yet.</p>'}</section>`}
</div></article>`;
}

export function render(store, { shared = false } = {}) {
  const items = store.ids().map((id) => store.load(id)).sort((a, b) => (a.step === 'done') - (b.step === 'done') || b.updatedAt.localeCompare(a.updatedAt));
  const open = items.filter((item) => item.step !== 'done');
  const waiting = open.filter(waitingFor).length;
  const title = waiting ? `${waiting} item${waiting === 1 ? '' : 's'} waiting for you` : open.length ? `${open.length} item${open.length === 1 ? '' : 's'} in progress` : 'Nothing in progress';
  const project = path.basename(store.root);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Progress of ${e(project)}</title>
<meta name="claude:search" content="The project's progress board: the step of each item, and its review gate and test results. For viewing only.">
<meta name="viewport" content="width=device-width,initial-scale=1">${shared ? '' : '<meta http-equiv="refresh" content="20">'}<style>${CSS}</style></head><body>
<header><h1>${shared ? `Progress of ${e(project)}` : title}</h1><p class="soft">${shared ? `${open.length} open item${open.length === 1 ? '' : 's'}, ` : `Project ${e(project)}, `}updated at ${time(new Date().toISOString())}</p></header>
<main>${items.map((item) => card(store, item, shared)).join('') || '<article><p>Run /gatecrew:run to start the first item.</p></article>'}</main></body></html>\n`;
}

export function writeDashboard(store) {
  const file = path.join(store.dir, 'dashboard.html');
  writeAtomic(file, render(store));
  return file;
}
// Named by its content, so the file the user looked at is the file that gets published.
export function writeShare(store) {
  const html = render(store, { shared: true });
  const file = path.join(store.dir, 'share', `${sha(html)}.html`);
  writeAtomic(file, html);
  return { file };
}
