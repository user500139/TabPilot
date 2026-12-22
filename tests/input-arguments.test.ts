import { expect, it } from 'vitest';
import { isActivationTool, isClickTool, isWriteTool } from '../extension/browser/effects';
import { checkArgs } from '../extension/browser/tools';

const input = { ref: 'r-12345678', waitForText: [] };
const activation = { ...input, externalEffect: false, confirmBeforeAction: false };
const point = { snapshot: 'shot', x: 5, y: 9, waitForText: [] };

it('limits shortcuts to known keys, unique modifiers and authorized input tools', () => {
  const shortcut = { ...activation, key: 'A', modifiers: ['Meta'] };
  expect(() => checkArgs('cdp_shortcut', shortcut)).not.toThrow();
  for (const modifiers of [[], ['Shift'], ['Unknown'], ['Meta', 'Meta']])
    expect(() => checkArgs('cdp_shortcut', { ...shortcut, modifiers })).toThrow();
  for (const key of ['PageUp', 'PageDown', 'Tab', 'Delete', 'Insert'])
    expect(() => checkArgs('cdp_key', { ...activation, key })).not.toThrow();
  expect(isActivationTool('cdp_shortcut')).toBe(true);
  expect(isClickTool('cdp_shortcut')).toBe(false);
  expect(isWriteTool('cdp_type')).toBe(true);
});

it('checks selections, per-character input and real wheel displacement', () => {
  for (const [start, end] of [[-1, 9], [4, 3], [2.2, 5]])
    expect(() => checkArgs('dom_selection', { ...input, start, end })).toThrow();
  expect(() => checkArgs('dom_selection', { ...input, start: 0, end: 0 })).not.toThrow();
  expect(() => checkArgs('cdp_type', { ...input, value: 'A 中😀' })).not.toThrow();
  for (const value of ['', 'go\n', '\t', 'x'.repeat(257)])
    expect(() => checkArgs('cdp_type', { ...input, value })).toThrow();
  expect(() => checkArgs('cdp_wheel', { ...point, deltaX: 7, deltaY: -9 })).not.toThrow();
  for (const deltaY of [0, NaN, 4001])
    expect(() => checkArgs('cdp_wheel', { ...point, deltaX: 0, deltaY })).toThrow();
});

it('requires explicit dialog semantics and refuses credential-bearing text', () => {
  const args = { ...activation, kind: 'prompt', expected: 'Label?', accept: true, response: 'red' };
  expect(() => checkArgs('cdp_dialog', args)).not.toThrow();
  for (const change of [
    { accept: false }, { kind: 'confirm' }, { expected: '请输入密码' }, { expected: 'Token:' },
    { response: 'Bearer abcdefghijk' }, { response: 'sk-1234567890' }, { response: 'x'.repeat(1025) },
  ]) expect(() => checkArgs('cdp_dialog', { ...args, ...change })).toThrow();
  for (const name of ['cdp_right_click', 'cdp_double_click', 'cdp_dialog', 'cdp_download']) {
    expect(isActivationTool(name)).toBe(true);
    expect(isClickTool(name)).toBe(true);
  }
  expect(() => checkArgs('cdp_download', { ...activation, path: '/example' })).toThrow();
});
