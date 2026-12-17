import { afterEach, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiService } from '../host/src/pi-session';
import { historyStore } from '../extension/history';
import type { NativeClient } from '../extension/native';
import { fixtureRoute, asFixtureInput } from './pi-provider.mjs';

let root: string, profile: string, service: PiService;
let model: (params: any) => Promise<unknown>;
export const native = {
  async request(method: string, params: any) {
    const payload = JSON.parse(JSON.stringify(params));
    return structuredClone(await service.request(method, payload));
  },
} as NativeClient;
export function respondWith(fn: typeof model) {
  model = fn;
  return native;
}
export function reopen() {
  service?.shutdown();
  service = new PiService(
    root,
    profile,
    fixtureRoute(async (request: any) => model(asFixtureInput(request))),
  );
  historyStore.connect(native);
  return service.history;
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tab-pilot-vitest-'));
  profile = crypto.randomUUID();
  reopen();
});
afterEach(() => {
  service.shutdown();
  rmSync(root, { recursive: true, force: true });
});
