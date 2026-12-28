// Trackers, wikis and chat are reached through the MCP servers the user already connected. This tool holds no
// address, login or token: it only knows which calls write, and which updates the user approved.
import { fail } from './util.mjs';

// Products of one vendor often share one server, so its name may show the vendor instead of the product.
const SERVICES = {
  jira: ['jira', 'atlassian'], confluence: ['confluence', 'atlassian'], notion: ['notion'], linear: ['linear'], github: ['github'],
  gitlab: ['gitlab'], asana: ['asana'], trello: ['trello'], clickup: ['clickup'], monday: ['monday'], slack: ['slack'], teams: ['teams'],
  gdrive: ['gdrive', 'google drive', 'google docs'], sentry: ['sentry'], figma: ['figma'],
};
export const SERVICE_NAMES = Object.keys(SERVICES);
const READS = new Set(['get', 'list', 'search', 'read', 'fetch', 'query', 'find', 'view', 'download', 'describe', 'export', 'whoami', 'authenticate', 'complete', 'lookup', 'check', 'analyze']);
const WRITES = new Set(['add', 'append', 'approve', 'archive', 'assign', 'close', 'comment', 'convert', 'copy', 'create', 'delete', 'duplicate', 'edit', 'fork', 'insert', 'link',
  'log', 'merge', 'move', 'patch', 'post', 'publish', 'push', 'put', 'remove', 'rename', 'reopen', 'reply', 'replace', 'resolve', 'restore', 'save', 'schedule', 'send', 'set', 'share', 'submit',
  'transition', 'trash', 'unassign', 'update', 'upload', 'write']);

// Null for a tool that is not a known service. The first verb in the tool's own name decides whether it writes.
export function externalCall(toolName) {
  const [, server, tool] = toolName?.match(/^mcp__(.+?)__(.+)$/) ?? [];
  if (!tool) return null;
  const words = (text) => text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const names = ` ${[...words(server), ...words(tool)].join(' ')} `;
  // The product named in the tool wins over the vendor, so a Jira approval does not open Confluence.
  const exact = SERVICE_NAMES.filter((name) => names.includes(` ${name} `));
  const services = exact.length ? exact : SERVICE_NAMES.filter((name) => SERVICES[name].some((alias) => names.includes(` ${alias} `)));
  if (!services.length) return null;
  const verb = words(tool).find((word) => READS.has(word) || WRITES.has(word));
  return { services, write: WRITES.has(verb) };
}

const HEADING = /^## (\S+) (.+?): (\S.*)$/;
// updates.md: "## jira PROJ-12: comment", then the exact text. Other headings belong to the text.
export function readUpdates(text) {
  const updates = [];
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const [, service, target, action] = line.match(HEADING) ?? [];
    if (service && SERVICE_NAMES.includes(service.toLowerCase())) updates.push({ n: updates.length + 1, service: service.toLowerCase(), target, action: action.trim(), text: '' });
    else if (updates.length) updates.at(-1).text += `${line}\n`;
    else if (line.trim() && !/^# /.test(line)) fail(`updates.md must start with a heading such as "## jira PROJ-12: comment". Services: ${SERVICE_NAMES.join(', ')}.`);
  }
  if (text.trim() && !updates.length) fail('updates.md holds no update. Remove it, or add one: "## jira PROJ-12: comment".');
  return updates.map((update) => ({ ...update, text: update.text.trim() }));
}
export const describe = (updates) => updates.map((u) => `${u.service} ${u.target}: ${u.action}`).join('; ');
export const withPr = (text, url) => text.replaceAll('{pr}', url ?? '{pr}');
