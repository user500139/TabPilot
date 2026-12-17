import type { HistoryMessage, Run } from '../../history';

export interface Transcript {
  messages: HistoryMessage[];
  runs: Run[];
}

type Row =
  | { kind: 'message'; message: HistoryMessage }
  | { kind: 'notice'; run: Run; detail?: string };

// Keep message sequence authoritative, including additional input during a run.
export function transcriptRows({ messages, runs }: Transcript): Row[] {
  const visible = messages.filter((message) => message.role !== 'tool');
  const last = new Map(visible.map((message) => [message.runId, message]));
  const notices = new Map(
    runs
      .filter((run) => ['paused', 'uncertain', 'failed', 'stopped'].includes(run.status))
      .map((run) => [run.id, run]),
  );
  const rows: Row[] = [];
  for (const message of visible) {
    rows.push({ kind: 'message', message });
    const run = notices.get(message.runId);
    if (run && last.get(run.id) === message) {
      const duplicate = message.role === 'assistant' && message.text === run.detail;
      rows.push({ kind: 'notice', run, detail: duplicate ? undefined : run.detail });
    }
  }
  return rows;
}
