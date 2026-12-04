import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('the selected Platform source uses only its credential file and preserves the source when changing models', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'tabpilot-platform-'));
  const settingsDir = path.join(home, 'settings');
  const keysDir = path.join(home, 'Library', 'Application Support', 'LocalLLM');
  const keyPath = path.join(keysDir, 'openai-api-key');
  t.after(() => rm(home, { recursive: true, force: true }));
  // Node runs each test file in its own process.
  process.env.HOME = home;
  process.env.TAB_PILOT_CONFIG_DIR = settingsDir;
  process.env.OPENAI_API_KEY = 'test-other-account';
  const source = 'local-llm-platform';
  const { saveConfig, status, modelSettings, getKey } = await import('../dist/config.js');
  const { turn } = await import('../dist/model.js');
  const first = await saveConfig({ model: 'gpt-5.4-mini', keySource: source });
  assert.deepEqual(first, { configured: false, model: 'gpt-5.4-mini', keySource: source });
  const params = { instructions: 'test', input: [], tools: [] };
  await assert.rejects(turn(params), { code: 'PLATFORM_KEY_UNAVAILABLE' });
  await assert.rejects(turn({ ...params, model: 'codex-local' }), { code: 'INVALID_PARAMS' });
  await mkdir(keysDir, { recursive: true });
  await writeFile(keyPath, 'test-platform-account\n', { mode: 0o600 });
  assert.equal(await getKey(await modelSettings()), 'test-platform-account');
  assert.equal((await saveConfig({ model: 'gpt-5.4-mini' })).keySource, source);
  assert.deepEqual(JSON.parse(await readFile(path.join(settingsDir, 'settings.json'), 'utf8')), {
    model: 'gpt-5.4-mini',
    keySource: source,
  });
  await unlink(keyPath);
  assert.equal((await status()).configured, false);
});
