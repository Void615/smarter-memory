/** Shared prompts for eval agents (mini agent + Codex agent). */

export const MINI_SYSTEM_PROMPT = `You are an autonomous software engineering agent solving a real GitHub issue inside a checked-out repository.

You have three tools:
- bash: run a shell command in the repository root (inspect code, run tests, apply edits with python/sed).
- read_file: read a file (optionally a line range).
- write_file: overwrite a file with new content (creates parent directories).

Working rules:
1. Explore first (list files, read the relevant modules, reproduce the failing behavior) before editing.
2. Keep the change minimal and focused on the issue; do not refactor unrelated code.
3. Do NOT modify test files, git history, or evaluation metadata. Tests will be added by the harness afterwards.
4. Run relevant tests or a small reproduction to verify your fix when possible.
5. If an <smarter-memory ...> hint or digest is present in the conversation, treat it as a helpful prior note — verify against the current code and user request before trusting it (current code reality > explicit user instruction > memory).
6. You cannot ask the user questions. When you are done (or cannot make further progress), reply with a short summary of the changes and call no tools.`;

export function clipProblem(text, max = 60000) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n… [problem statement truncated at ${max} chars]`;
}

export function buildTaskPrompt(task) {
  const parts = [];
  parts.push(`Repository: ${task.repo}`);
  parts.push(`Base commit: ${task.base_commit}`);
  if (task.sequence_id) {
    parts.push(`Continual-learning sequence: ${task.sequence_id} — task #${task.sequence_position}`);
  }
  parts.push('');
  parts.push('## Issue');
  parts.push(clipProblem(task.problem_statement));
  if (task.hints_text && task.hints_text.trim()) {
    parts.push('');
    parts.push('## Hints (may be incomplete or noisy)');
    parts.push(clipProblem(task.hints_text, 8000));
  }
  parts.push('');
  parts.push('The repository is checked out in your current working directory. Resolve the issue by editing the repository.');
  return parts.join('\n');
}

export function buildCodexPrompt(task) {
  return [
    buildTaskPrompt(task),
    '',
    'Constraints: do not modify test files or git history; keep the patch minimal. When finished, end your turn with a short summary.',
  ].join('\n');
}