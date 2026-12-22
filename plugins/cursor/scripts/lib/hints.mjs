// Shared user-facing hints for the job commands (status / result / cancel).

/**
 * Message shown when a job id the user supplied does not resolve.
 *
 * The common cause is copying Claude Code's own background-command ID
 * ("Command running in background with ID: …") instead of the Cursor job id —
 * they are different values, and the real Cursor id is printed inside the job's
 * own output, not in Claude Code's background notification. Rather than guess
 * whether `id` is a Claude Code id (a fragile, coupling heuristic), we always
 * append the recovery hint.
 *
 * @param {string} id
 * @returns {string}
 */
export function jobNotFoundMessage(id) {
  return (
    `No job \`${id}\` found for this repository.\n` +
    `Hint: if you copied this ID from a Claude Code background notification ` +
    `("Command running in background with ID: …"), that is Claude Code's own ID, ` +
    `not the Cursor job ID. Run \`/cursor:status\` with no arguments to list ` +
    `tracked jobs and copy the real ID.\n`
  );
}

/**
 * What to show when a run failed and cursor-agent explained why on stderr.
 * Without it a logged-out CLI or a rejected model id surfaces only as
 * "(no final message captured)".
 *
 * @param {string|undefined} stderr  Tail of cursor-agent's stderr.
 * @returns {string}  Empty when there is nothing to add.
 */
export function stderrNote(stderr) {
  const text = String(stderr ?? '').trim();
  if (!text) return '';
  const lines = ['cursor-agent reported:', '', '```', text.replace(/```/g, "'''"), '```'];
  if (
    /authentication required|not logged in|not authenticated|unauthori[sz]ed|\blogin\b/i.test(text)
  ) {
    lines.push(
      '',
      'Cursor CLI is not logged in. Run `cursor-agent login` in a terminal, then try again.',
    );
  }
  return lines.join('\n');
}
