import { guard, record, sessionNote } from '../lib/hooks.mjs';

let text = '';
for await (const chunk of process.stdin) text += chunk;

try {
  const input = JSON.parse(text);
  if (input.hook_event_name === 'PreToolUse') {
    const reason = guard(input);
    if (reason) {
      console.error(`Gatecrew: ${reason}`);
      process.exitCode = 2;
    }
  } else if (input.hook_event_name === 'PostToolUse') {
    const problems = record(input);
    if (problems.length) {
      console.error(`Gatecrew: ${problems.join(' ')}`);
      process.exitCode = 2;
    }
  } else if (input.hook_event_name === 'SessionStart') {
    const note = sessionNote(input);
    if (note) console.log(note);
  }
} catch (error) {
  // A fault here must be seen, but must not stop work in the user's session.
  console.error(`Gatecrew hook error: ${error.message}`);
  process.exitCode = 1;
}
