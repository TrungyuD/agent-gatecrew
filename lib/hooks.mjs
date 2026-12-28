import { Store, findRoot } from './store.mjs';
import { NEXT } from './machine.mjs';
import { recordAnswer } from './actions.mjs';
import { writeDashboard } from './dashboard.mjs';

const STATE_FILES = /\.gatecrew\/.*(state\.json|approvals\.jsonl|reviews\.jsonl|messages\.jsonl)/;

// Text in quotes is usually a message or a pattern, unless a shell is told to run it.
function bare(command) {
  if (/\b(?:sh|bash|zsh)\s+-\w*c\b|\beval\b/.test(command)) return command;
  // A quoted program path is still the program, at the start of a command or handed to node.
  return command
    .replace(/(["'])([^"']*\/gatecrew)\1/g, (_, quote, program) => program.replace(/\s/g, '_'))
    .replace(/(^|[;&|(\n]\s*)(["'])([^"']*)\2/g, (_, start, quote, program) => start + program.replace(/\s/g, '_'))
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""');
}

// A guard against mistakes by a cooperative agent, not a security boundary.
export function guard(input) {
  const root = findRoot(input.cwd);
  if (!root) return null;
  const store = new Store(root);
  const tool = input.tool_input ?? {};
  if (['Write', 'Edit', 'MultiEdit'].includes(input.tool_name)) {
    return STATE_FILES.test(tool.file_path ?? '') ? 'Only the gatecrew command writes this file.' : null;
  }
  if (input.tool_name !== 'Bash') return null;
  const command = tool.command ?? '';
  const text = bare(command);
  if (/(?:^|[\s;&|(/])gatecrew\s+approve\b/.test(text)) return 'Approval belongs to the user. Show the question from "gatecrew ask" with AskUserQuestion.';
  if (STATE_FILES.test(command) && /(?:^|[^<>0-9&])>|\btee\b|\bsed\s+-i|\b(?:rm|mv|cp|truncate)\b/.test(command)) return 'Only the gatecrew command writes the state files.';
  const open = store.open().map((item) => item.id);
  if (!open.length) return null;
  const here = open.find((id) => `${input.cwd}/`.includes(`/worktrees/${id}/`));
  const active = here ?? (open.includes(store.active()) ? store.active() : open[0]);
  // Only global options may stand between git and its subcommand, so "git stash push" is not a push.
  if (/\bgit\s+(?:(?:-[Cc]|--git-dir|--work-tree|--namespace)[\s=]+\S+\s+|-\S+\s+)*push\b/.test(text)) return `Item ${active} is open. Push goes through "gatecrew deliver ${active}", after the user approves. If the user wants to push something else, they can run it themselves.`;
  if (/\bgh\b[^;&|\n]*\spr\s+(?:create|merge)\b/.test(text)) return `Item ${active} is open. Pull requests go through "gatecrew deliver ${active}"; merging is left to the user.`;
  return null;
}

const nameOf = (input) => input.teammate_name ?? input.agent_name ?? input.agent_type?.split(':').at(-1) ?? 'lead';

export function record(input) {
  const problems = [];
  const root = findRoot(input.cwd);
  if (!root) return problems;
  const store = new Store(root);
  if (input.tool_name === 'SendMessage') {
    const { to, message, summary } = input.tool_input ?? {};
    const text = typeof message === 'string' ? message : JSON.stringify(message ?? summary ?? '');
    const named = text.match(/\b(?:LOCAL|ISSUE)-\d+\b/)?.[0];
    const id = named && store.ids().includes(named) ? named : store.active();
    if (id) store.append(id, 'messages.jsonl', { from: nameOf(input), to: String(to), text: text.slice(0, 4000) });
  }
  if (input.tool_name === 'AskUserQuestion') {
    for (const [text, answer] of Object.entries(input.tool_response?.answers ?? {})) {
      const outcome = recordAnswer(store, text, answer);
      if (outcome && !outcome.recorded) problems.push(`The answer was not recorded: ${outcome.reason}. Run "gatecrew ask" again and pass its JSON unchanged.`);
    }
  }
  writeDashboard(store);
  return problems;
}

export function sessionNote(input) {
  const root = findRoot(input.cwd);
  if (!root) return null;
  const store = new Store(root);
  const id = store.active();
  if (!id) return null;
  const item = store.load(id);
  if (item.step === 'done') return null;
  return `Gatecrew: ${id} is open at step ${item.step}${item.blocked ? ' (blocked, the user decides)' : ''}. Next: ${NEXT[item.step]} Use /gatecrew:resume only when the user wants to continue it.`;
}
