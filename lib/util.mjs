import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export class GatecrewError extends Error {}
export const fail = (message) => { throw new GatecrewError(message); };
export const now = () => new Date().toISOString();
export const sha = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
// A missing file reads as empty, also when another process removes it at this moment.
export function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}
export const firstLine = (text) => text.split(/\r?\n/, 1)[0];

// Rename is atomic, so a reader never sees half a file.
export function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(temp, text);
  fs.renameSync(temp, file);
}
export const writeJson = (file, value) => writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);

export function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
  // A command that hit its timeout can still exit with 0 while it cleans up. That is a failure.
  const code = result.error ? result.status || 1 : result.status ?? 1;
  return { code, out: result.stdout ?? '', err: [result.stderr, result.error?.message].filter(Boolean).join('\n') };
}
export function git(cwd, ...args) {
  const result = run('git', ['-C', cwd, ...args]);
  if (result.code !== 0) fail(`git ${args[0]} failed in ${cwd}: ${result.err.trim()}`);
  return result.out.trim();
}

export function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// An empty file belongs to a process between create and write, unless it stays empty.
function abandoned(file) {
  // Read before stat: if the lock changes hands in between, the new file is young and not abandoned.
  const owner = readText(file);
  if (owner) return !alive(Number(owner));
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return Boolean(stat) && Date.now() - stat.mtimeMs > 2000;
}
// Only the holder of the side lock may delete, and it looks again first. Without that, a slow
// contender could delete the lock that a faster one had just taken over.
function recover(file) {
  const side = `${file}.recover`;
  try {
    fs.writeFileSync(side, String(process.pid), { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const stat = fs.statSync(side, { throwIfNoEntry: false });
    if (stat && Date.now() - stat.mtimeMs > 10000) fs.rmSync(side, { force: true });
    pause(20);
    return;
  }
  try { if (abandoned(file)) fs.rmSync(file, { force: true }); } finally { fs.rmSync(side, { force: true }); }
}

// The lock is a file holding the owner's pid. A lock whose owner died is taken over.
export function acquireLock(file, { waitMs = 15000, stepMs = 50 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      return () => { if (readText(file) === String(process.pid)) fs.rmSync(file, { force: true }); };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const owner = readText(file);
    if (abandoned(file)) {
      recover(file);
      continue;
    }
    if (Date.now() > until) fail(`Busy: ${file} is held by process ${owner || 'unknown'}.`);
    pause(stepMs);
  }
}
export function withLock(file, action, options) {
  const release = acquireLock(file, options);
  try { return action(); } finally { release(); }
}
