import type { HistoryMessage, Run } from '../../history/types';

export interface Transcript {
  messages: HistoryMessage[];
  runs: Run[];
}

type Row =
  | { kind: 'message'; message: HistoryMessage }
  | { kind: 'notice'; run: Run; input?: string; detail?: string };

// taskId is the historical IndexedDB key for the run that owns a message.
// Keep message sequence authoritative, including additional input during a run.
export function transcriptRows({ messages, runs }: Transcript): Row[] {
  const visible = messages.filter((message) => message.role !== 'tool');
  const last = new Map(visible.map((message) => [message.taskId, message]));
  const notices = new Map(
    runs
      .filter((run) => ['paused', 'uncertain', 'failed', 'stopped'].includes(run.status))
      .map((run) => [run.id, run]),
  );
  // Older versions could fail page binding before saving the user message.
  const unlinked = [...notices.values()]
    .filter((run) => !last.has(run.id))
    .sort((a, b) => a.createdAt - b.createdAt);
  const rows: Row[] = [];
  let next = 0;
  function appendUnlinked(before: number) {
    while (next < unlinked.length && unlinked[next]!.createdAt < before) {
      const run = unlinked[next++]!;
      rows.push({ kind: 'notice', run, input: run.input, detail: run.detail });
    }
  }
  for (const message of visible) {
    appendUnlinked(message.createdAt);
    rows.push({ kind: 'message', message });
    const run = message.taskId && notices.get(message.taskId);
    if (run && last.get(run.id) === message) {
      const duplicate = message.role === 'assistant' && message.text === run.detail;
      rows.push({ kind: 'notice', run, detail: duplicate ? undefined : run.detail });
    }
  }
  appendUnlinked(Infinity);
  return rows;
}
