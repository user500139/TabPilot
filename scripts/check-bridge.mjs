import { testBridge } from '../tests/bridge-fixture.mjs';
// Real Chrome + official bridge, in a throwaway browser profile. Run after build:host.
import { chromium } from 'playwright';
import { buildPageAdapter } from '../tests/page-adapter.mjs';
import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { frame, FrameReader } from '../host/dist/framing.js';

const exec = promisify(execFile);
const base = await mkdtemp(path.join(tmpdir(), 'tab-pilot-bridge-test-'));
const server = createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(
    '<title>Identical fixture</title><input id="draft" aria-label="Draft" onkeydown="this.dataset.lastKey=event.key"><button disabled data-tabpilot-ref="submit">Go</button><output>0</output><script>document.querySelector("button").onclick = () => document.querySelector("output").value = 1 + Number(document.querySelector("output").value)</script>',
  );
});
let browser, host;
try {
  const extension = await testBridge(base, process.argv[2]);
  const manifest = JSON.parse(await readFile(path.join(extension, 'manifest.json'), 'utf8'));
  const version = manifest.version;
  const executable = process.env.TAB_PILOT_CHROME_EXECUTABLE || chromium.executablePath();
  const profile = path.join(base, 'chrome');
  const manifestDirectory = path.join(profile, 'NativeMessagingHosts');
  await exec(process.execPath, [
    fileURLToPath(new URL('./install-host.mjs', import.meta.url)),
    '--manifest-dir',
    manifestDirectory,
  ]);
  const installed = JSON.parse(
    await readFile(path.join(manifestDirectory, 'com.tabpilot.host.json'), 'utf8'),
  );
  assert.deepEqual(installed.allowed_origins, ['chrome-extension://loleaijdngmfpnaidlhlahnlajbepomf/']);
  const adapter = path.join(base, 'adapter'),
    entry = path.join(base, 'entry.ts');
  const here = fileURLToPath(new URL('../extension/', import.meta.url));
  await writeFile(
    entry,
    `import * as api from ${JSON.stringify(path.join(here, 'browser/index.ts'))};
    import {NativeClient} from ${JSON.stringify(path.join(here, 'native.ts'))};
    const host=new NativeClient(); globalThis.adapter=api; globalThis.rpc=host.request.bind(host);`,
  );
  await buildPageAdapter(entry, adapter);
  const app = JSON.parse(
    await readFile(
      fileURLToPath(new URL('../.output/chrome-mv3/manifest.json', import.meta.url)),
      'utf8',
    ),
  );
  await writeFile(
    path.join(adapter, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'Tab Pilot bridge adapter check',
      version: '1.0',
      key: app.key,
      permissions: ['debugger', 'tabs', 'scripting', 'nativeMessaging'],
      host_permissions: ['http://127.0.0.1/*'],
      background: { service_worker: 'worker.js', type: 'module' },
    }),
  );
  const extensions = extension + ',' + adapter;
  browser = await chromium.launchPersistentContext(profile, {
    executablePath: executable,
    headless: true,
    channel: 'chromium',
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--disable-extensions-except=' + extensions, '--load-extension=' + extensions],
  });
  host = spawn(installed.path, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  const reader = new FrameReader();
  host.stdout.on('data', (chunk) =>
    reader.push(chunk, (msg) => {
      if (msg.event === 'pw.authorize') {
        assert.ok(pending.has(msg.requestId));
        assert.equal(new URL(msg.url).host, 'mmlmfjhmonkocbjadbfplnigmagldckm');
        void browser.newPage().then((page) => page.goto(msg.url));
        return;
      }
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve(msg);
      }
    }),
  );
  function rpc(method, params = {}) {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('RPC timeout: ' + method));
      }, 50_000);
      pending.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      host.stdin.write(frame({ id, method, params }));
    });
  }
  assert.equal((await rpc('config.status')).ok, true);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const target = browser.pages()[0] || (await browser.newPage());
  const other = await browser.newPage();
  const docs = [];
  for (const page of [target, other]) {
    await page.goto(origin);
    const marker = randomUUID(),
      draft = randomUUID();
    await page.locator('#draft').fill(draft);
    await page.evaluate((value) => (document.documentElement.dataset.tabpilotDocument = value), marker);
    docs.push({ marker, draft });
  }
  async function selectTab(which) {
    const tab = await browser.waitForEvent('page', { timeout: 35_000 });
    await tab.waitForURL('chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/connect.html*', {
      timeout: 8_000,
    });
    await tab.getByText('Identical fixture', { exact: true }).nth(which).click();
    await tab.getByRole('button', { name: 'Allow', exact: true }).click();
  }
  const args = { marker: docs[0].marker, origin, tabId: 1, ref: 'submit' };
  assert.deepEqual((await rpc('pw.status', args)).result, { ready: false });
  assert.equal((await rpc('pw.action', { ...args, op: 'read' })).error.code, 'BRIDGE_UNAVAILABLE');
  const [connected] = await Promise.all([rpc('pw.connect', args), selectTab(0)]);
  assert.deepEqual(connected.result, { ready: true }, JSON.stringify(connected.error));
  assert.deepEqual((await rpc('pw.status', args)).result, { ready: true });
  const initial = await rpc('pw.action', { ...args, op: 'read' });
  assert.deepEqual(initial.result, { visible: true, enabled: false }, JSON.stringify(initial.error));
  await target.evaluate(() => setTimeout(() => (document.querySelector('button').disabled = false), 300));
  assert.deepEqual((await rpc('pw.action', { ...args, op: 'wait' })).result, {
    visible: true,
    enabled: true,
  });
  assert.deepEqual((await rpc('pw.action', { ...args, op: 'click' })).result, { dispatched: true });
  assert.equal(await target.locator('#draft').inputValue(), docs[0].draft);
  assert.equal(await target.locator('output').innerText(), '1');
  assert.deepEqual((await rpc('pw.release', { marker: docs[0].marker })).result, { released: true });
  const [wrong] = await Promise.all([rpc('pw.connect', args), selectTab(1)]);
  assert.equal(wrong.error?.code, 'WRONG_DOCUMENT', JSON.stringify(wrong));
  assert.equal(await other.locator('#draft').inputValue(), docs[1].draft);
  assert.equal(await other.locator('output').innerText(), '0');
  // Exercise the shipped adapters' connection handover in both directions. The CDP
  // A screenshot must preserve an existing Playwright session. CDP input
  // still takes exclusive control when it dispatches events.
  const worker =
    browser.serviceWorkers().find((w) => new URL(w.url()).host === 'loleaijdngmfpnaidlhlahnlajbepomf') ||
    (await browser.waitForEvent('serviceworker', {
      predicate: (w) => new URL(w.url()).host === 'loleaijdngmfpnaidlhlahnlajbepomf',
    }));
  await target.bringToFront();
  const { binding, field, button } = await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const binding = await adapter.bindTab(tab.id);
    const page = await adapter.observe(binding);
    return {
      binding,
      field: page.controls.find((e) => e.label === 'Draft').ref,
      button: page.controls.find((e) => e.label === 'Go').ref,
    };
  });
  const act = (name, args) =>
    worker.evaluate(
      async ({ binding, name, args }) => {
        const { confirmation } = await adapter.prepareAction(binding, name, args);
        const result = await adapter.executeAction(binding, name, args, rpc, confirmation);
        return { data: result.data, hasImage: !!result.image };
      },
      { binding, name, args },
    );
  const options = { externalEffect: false, confirmBeforeAction: false, waitForText: [] };
  await act('cdp_key', { ref: field, key: 'Home', ...options });
  assert.equal(await target.locator('#draft').getAttribute('data-last-key'), 'Home');
  assert.ok((await act('cdp_screenshot', {})).hasImage);
  assert.equal(await worker.evaluate((b) => adapter.playwrightReady(b, rpc), binding), false);
  await Promise.all([worker.evaluate((b) => adapter.connectPlaywright(b, rpc), binding), selectTab(0)]);
  assert.ok((await act('cdp_screenshot', {})).hasImage);
  assert.equal(await worker.evaluate((b) => adapter.playwrightReady(b, rpc), binding), true);
  const read = await act('pw_read', { ref: button });
  await worker.evaluate((b) => adapter.releaseBrowser(b, rpc, true), binding);
  assert.equal(await worker.evaluate((b) => adapter.playwrightReady(b, rpc), binding), true);
  assert.deepEqual(read.data, { visible: true, enabled: true });
  const fresh = await worker.evaluate(async b => {
    await adapter.renewBinding(b);
    const { controls } = await adapter.observe(b);
    return {
      field: controls.find(c => c.label === 'Draft').ref,
      button: controls.find(c => c.label === 'Go').ref,
    };
  }, binding);
  assert.notEqual(fresh.button, button);
  assert.notEqual(fresh.field, field);
  await assert.rejects(act('pw_click', { ref: button, ...options }), /控件已变化/);
  await act('pw_click', { ref: fresh.button, ...options });
  assert.equal(await target.locator('output').innerText(), '2');
  await act('cdp_key', { ref: fresh.field, key: 'End', ...options });
  assert.equal(await worker.evaluate((b) => adapter.playwrightReady(b, rpc), binding), false);
  assert.equal(await target.locator('#draft').getAttribute('data-last-key'), 'End');
  assert.equal(await target.locator('#draft').inputValue(), docs[0].draft);
  assert.equal(await other.locator('#draft').inputValue(), docs[1].draft);
  assert.equal(await other.locator('#draft').getAttribute('data-last-key'), null);
  assert.equal(await other.locator('output').innerText(), '0');
  await worker.evaluate((binding) => adapter.releaseBrowser(binding, rpc), binding);
  console.log(
    JSON.stringify({
      handoff: 'CDP → Playwright → CDP',
      bridgeVersion: version,
      chromeVersion: browser.browser().version(),
      nativeHost: 'ok',
      read: 'ok',
      wait: 'ok',
      click: 'ok',
      documentDraft: 'preserved',
      wrongTabWrites: 0,
    }),
  );
} finally {
  host?.stdin.end();
  host?.kill();
  await browser?.close();
  server.closeAllConnections();
  server.close();
  await rm(base, { recursive: true, force: true });
}
