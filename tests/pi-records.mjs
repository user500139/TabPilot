import { parseSessionEntries } from '@earendil-works/pi-coding-agent';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { directory } from '../host/dist/config.js';

// Read the test profile's persisted evidence without opening a second writer
// or triggering recovery while Chrome is still executing the current run.
export async function piRecords(surface) {
  const profile = await surface.evaluate(async () => (await chrome.storage.local.get('piProfile')).piProfile);
  if (!/^[a-f0-9-]{36}$/.test(profile)) throw Error('missing test profile');
  return readRecords(path.join(directory, 'sessions', profile));
}

export async function readRecords(folder) {
  const runs = new Map(),
    actions = new Map(),
    messages = [],
    calls = [],
    compactions = [];
  for (const file of await readdir(folder)) {
    if (!file.endsWith('.jsonl')) continue;
    const entries = parseSessionEntries(await readFile(path.join(folder, file), 'utf8'));
    let runId;
    for (const e of entries) {
      if (e.type === 'custom' && e.customType === 'tab-pilot') {
        const { run, action, message } = e.data;
        if (run) {
          runs.set(run.id, run);
          runId = run.id;
        }
        if (action) actions.set(action.runId + ':' + action.callId, action);
        if (message) messages.push(message);
      }
      if (e.type === 'message' && e.message.role === 'assistant') {
        const { model, usage } = e.message;
        calls.push({ runId, model, inputTokens: usage?.input, outputTokens: usage?.output });
      }
      if (e.type === 'compaction') compactions.push({ conversationId: entries[0].id, summary: e.summary });
    }
  }
  return { runs: [...runs.values()], actions: [...actions.values()], messages, calls, compactions };
}
