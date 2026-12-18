import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanToolText } from '../dist/redaction.js';
import { maskMirrors } from '../dist/shared/mask.js';

test('overlapping mirrors are fully hidden regardless of the order of the sensitive fields', () => {
  const fields = { apiKey: 'abc123', password: 'abc123456', secret: '456XYZ' };
  const label = '处理 abc123456XYZ 或 abc123456 的结果';
  for (const order of [fields, Object.fromEntries(Object.entries(fields).reverse())]) {
    const result = JSON.parse(cleanToolText(JSON.stringify({ label, ...order })));
    assert.equal(result.label, '处理 [已隐藏] 或 [已隐藏] 的结果');
  }
});

test('a mask covers self-overlaps and existing private spans without shifting DOM offsets', () => {
  const raw = '🧪 abcabcabc… xyz';
  const masked = maskMirrors(raw, new Set(['', 'abcabc']), '🧪 ab\0\0bcabc… \0\0\0');
  assert.equal(masked.length, raw.length);
  assert.equal(masked, '🧪 ' + '\0'.repeat(9) + '… \0\0\0');
});

test('standalone masks cannot expose the rest of a later labelled secret', () => {
  const secret = 'sk-abcdefghij!suffix';
  const result = JSON.parse(cleanToolText(JSON.stringify({ title: secret, text: '密码：' + secret })));
  assert.deepEqual(result, { title: '[已隐藏]', text: '密码：[已隐藏]' });
});
