import type { PageObservation } from './page';

/** Compare visible text nodes, including their multiplicity. The same topic can already appear in a heading. */
function addedLines(before: PageObservation | undefined, after: PageObservation) {
  const counts = new Map<string, number>();
  if (before && before.url === after.url) {
    for (const line of before.text.split('\n')) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return after.text.split('\n').filter((line) => {
    const count = counts.get(line) ?? 0;
    if (count) counts.set(line, count - 1);
    return !count && line.trim().length > 0;
  });
}

export type WriteObservationStatus = 'matched' | 'observed' | 'timed_out';

export async function observeAfterWrite(
  before: PageObservation | undefined,
  targets: string[],
  read: () => Promise<PageObservation>,
  revision: () => Promise<string | undefined>,
  signal: AbortSignal,
): Promise<{ observation: PageObservation; status: WriteObservationStatus; evidence: string[] }> {
  const deadline = Date.now() + 4000;
  let previous = before;
  let lastRevision: string | undefined;
  let observation: PageObservation | undefined;
  for (;;) {
    signal.throwIfAborted();
    const expired = Date.now() >= deadline;
    const currentRevision = targets.length && !expired ? await revision() : undefined;
    // Most async waits only check the cheap document revision. Always take a final snapshot on timeout.
    if (!observation || currentRevision === undefined || currentRevision !== lastRevision) {
      observation = await read();
      signal.throwIfAborted();
      const added = addedLines(previous, observation);
      const match = targets.length
        ? added.find((line) => targets.some((target) => line.includes(target.trim())))
        : undefined;
      if (!targets.length || match || expired) {
        const status = match ? 'matched' : targets.length ? 'timed_out' : 'observed';
        const evidence = match ? [match] : addedLines(before, observation).slice(0, 6);
        return { observation, status, evidence };
      }
      previous = observation;
      lastRevision = currentRevision;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(180, Math.max(0, deadline - Date.now()))));
  }
}
