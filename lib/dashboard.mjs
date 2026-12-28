import path from 'node:path';
import { sha, writeAtomic } from './util.mjs';
import { STEPS, isRunning, waitingFor } from './machine.mjs';

export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const e = escapeHtml;
const time = (iso) => new Date(iso).toLocaleString('vi-VN', { dateStyle: 'short', timeStyle: 'short' });

const STEP_NAMES = {
  brainstorm: 'Brainstorm', plan: 'Lập plan', 'plan-gate': 'Review plan', 'plan-approval': 'Duyệt plan', code: 'Code', test: 'Test',
  'code-gate': 'Review code', fix: 'Sửa lỗi', qa: 'QA', 'final-gate': 'Gate cuối', deliver: 'Giao', done: 'Xong',
};
// "fix" is a detour, not a stage, so the track leaves it out and shows it at the code review.
// Titles are typed by people and may hold a local path. Paths can contain spaces, so the rest of the title goes too.
const withoutPaths = (text) => text.replace(/(^|[\s"'`(=:])(?:file:\/\/|~[\\/]|[A-Za-z]:[\\/]|\\\\|\/(?=\S)).*$/s, '$1[đường dẫn]');
const TRACK = STEPS.filter((step) => step !== 'fix');
const GATE_NAMES = { plan: 'Plan', code: 'Code', final: 'Gate cuối' };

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
ol.track{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(11,minmax(0,1fr));gap:4px}
.track li{border-top:8px solid var(--line);padding-top:6px;font-size:13px;line-height:1.25;color:var(--soft)}
.track .past{border-color:var(--ink)}.track .now{border-color:var(--red);color:var(--ink);font-weight:600}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:20px 32px}
ul{list-style:none;margin:0;padding:0}ul li{padding:7px 0;border-top:1px solid var(--line);overflow-wrap:anywhere}
.log{max-height:260px;overflow:auto}
@media(max-width:760px){ol.track{grid-template-columns:minmax(0,1fr)}.track li{border-top:0;border-left:8px solid var(--line);padding:2px 0 2px 10px}}
`;

function gateLine(item, gate) {
  const result = item.gates[gate];
  if (item.running?.gate === gate && isRunning(item)) return `đang review (lần ${item.running.n})`;
  if (!result) return 'chưa review';
  if (result.error && !result.verdict) return 'reviewer lỗi, chưa có kết quả';
  const verdict = result.verdict === 'APPROVE' ? (result.provisional ? 'duyệt tạm' : 'đạt') : 'từ chối';
  return `${verdict}, lần ${result.n}, ${result.model}`;
}

function e2eLines(item, shared) {
  if (!item.e2e) return '';
  const { ok, error, rows, problems, files } = item.e2e;
  const result = error ? 'chưa có kết quả' : ok ? `đạt, ${rows.length} tiêu chí` : 'không đạt';
  const detail = shared ? '' : [error, ...problems].filter(Boolean).map((text) => `<br><span class="soft">${e(text)}</span>`).join('');
  const shots = shared ? [] : files.filter((f) => /\.(?:png|jpe?g|webm)$/i.test(f)).slice(0, 8);
  const links = shots.map((f) => `<a href="${e(f.split(path.sep).map(encodeURIComponent).join('/'))}">${e(path.basename(f))}</a>`).join(', ');
  return `<li>E2E: ${result}${detail}${links ? `<br>${links}` : ''}</li>`;
}

function card(store, item, shared) {
  const at = TRACK.indexOf(item.step === 'fix' ? 'code-gate' : item.step);
  const track = TRACK.map((step, i) => {
    const state = i < at || item.step === 'done' ? 'past' : i === at ? 'now' : '';
    const label = item.step === 'fix' && step === 'code-gate' ? STEP_NAMES.fix : STEP_NAMES[step];
    return `<li class="${state}"${state === 'now' ? ' aria-current="step"' : ''}>${label}</li>`;
  }).join('');
  const wait = waitingFor(item);
  const test = item.tests.at(-1);
  const refusals = Object.entries(item.rounds).filter(([, n]) => n > 0).map(([key, n]) => `${key} ${n}`).join(', ') || 'không có';
  const history = item.history.slice(-8).reverse().map((h) => `<li><span class="soft">${time(h.at)}</span> ${e(STEP_NAMES[h.to])}${shared ? '' : `: ${e(h.note)}`}</li>`).join('');
  const messages = shared ? [] : store.lines(item.id, 'messages.jsonl').slice(-30).reverse();
  return `<article>
<div class="top"><h2>${e(item.id)} ${e(shared ? withoutPaths(item.title) : item.title)}</h2><span class="soft">${item.dropped ? 'Đã bỏ, ' : ''}${item.risk === 'high' ? 'Rủi ro cao, ' : ''}cập nhật ${time(item.updatedAt)}</span></div>
${wait ? `<p class="wait">${e(shared ? 'Đang chờ quyết định của người phụ trách' : wait)}</p>` : ''}
<ol class="track">${track}</ol>
<div class="cols">
<section><h3>Gate và test</h3><ul>${Object.keys(GATE_NAMES).map((g) => `<li>${GATE_NAMES[g]}: ${e(gateLine(item, g))}</li>`).join('')}
<li>Test gần nhất: ${test ? `${test.code === 0 ? 'đạt' : 'không đạt'}, ${time(test.at)}` : 'chưa chạy'}</li>${e2eLines(item, shared)}<li>Số lần bị từ chối liên tiếp: ${e(refusals)}</li>
${item.pr && /^https:\/\//.test(item.pr.url) ? `<li><a href="${e(item.pr.url)}">Pull request</a></li>` : ''}</ul></section>
<section><h3>Các bước gần đây</h3><ul>${history}</ul></section>
${shared ? '' : `<section><h3>Tin nhắn giữa các agent</h3>${messages.length ? `<ul class="log">${messages.map((m) => `<li><b>${e(m.from)}</b> gửi <b>${e(m.to)}</b> <span class="soft">${time(m.at)}</span><br>${e(m.text)}</li>`).join('')}</ul>` : '<p class="soft">Chưa có tin nhắn.</p>'}</section>`}
</div></article>`;
}

export function render(store, { shared = false } = {}) {
  const items = store.ids().map((id) => store.load(id)).sort((a, b) => (a.step === 'done') - (b.step === 'done') || b.updatedAt.localeCompare(a.updatedAt));
  const open = items.filter((item) => item.step !== 'done');
  const waiting = open.filter(waitingFor).length;
  const title = waiting ? `${waiting} việc đang chờ bạn` : open.length ? `${open.length} việc đang chạy` : 'Không có việc nào đang chạy';
  const project = path.basename(store.root);
  return `<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><title>Tiến độ ${e(project)}</title>
<meta name="claude:search" content="Bảng tiến độ công việc của dự án: từng việc đang ở bước nào, kết quả các gate review và test. Chỉ để xem.">
<meta name="viewport" content="width=device-width,initial-scale=1">${shared ? '' : '<meta http-equiv="refresh" content="20">'}<style>${CSS}</style></head><body>
<header><h1>${shared ? `Tiến độ ${e(project)}` : title}</h1><p class="soft">${shared ? `${open.length} việc đang mở, ` : `Dự án ${e(project)}, `}cập nhật lúc ${time(new Date().toISOString())}</p></header>
<main>${items.map((item) => card(store, item, shared)).join('') || '<article><p>Chạy /gatecrew:run để bắt đầu việc đầu tiên.</p></article>'}</main></body></html>\n`;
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
