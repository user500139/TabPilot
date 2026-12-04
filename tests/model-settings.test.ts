import { expect, it } from 'vitest';
import { configStatus, configUpdate, selectedSource } from '../extension/entrypoints/sidepanel/model-settings';

it('preserves the key source independently of the OpenAI model name', () => {
  const model = 'gpt-5.4-mini';
  const platform = { model, configured: true, keySource: 'local-llm-platform' as const };
  expect(configStatus(platform)).toContain('LocalLLM 的 OpenAI API Key');
  expect(configUpdate(selectedSource(platform), model, 'discarded')).toEqual({
    model, keySource: 'local-llm-platform',
  });
  expect(configUpdate('keychain', model, ' new-key ')).toEqual({
    model, keySource: 'keychain', apiKey: 'new-key',
  });
  expect(configUpdate('keychain', model, '')).toEqual({ model, keySource: 'keychain' });
});

it('keeps the local Codex route and legacy environment or missing key distinguishable', () => {
  expect(configUpdate('local-llm', 'codex-local', 'discarded')).toEqual({
    model: 'codex-local', keySource: 'local-llm',
  });
  expect(selectedSource({ model: 'codex-local', configured: false, keySource: 'local-llm' })).toBe('local-llm');
  expect(selectedSource({ model: 'gpt-5.4-mini', configured: true, keySource: 'environment' })).toBe('keychain');
  expect(selectedSource({ model: 'gpt-5.4-mini', configured: false, keySource: null })).toBe('keychain');
});
