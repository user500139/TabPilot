import assert from 'node:assert/strict';
import test from 'node:test';
import { limitToolResult, resultTokens, SHORT_RESULT_TOKENS, tokenCount } from '../dist/tool-result.js';

function receipt(text, image) {
  return {
    role: 'toolResult',
    toolName: 'dom_observe',
    toolCallId: 'call-1',
    details: { runId: 'run-1', ...(image && { rawScreenshot: false }) },
    isError: false,
    timestamp: 123,
    content: [{ type: 'text', text }, ...(image ? [image] : [])],
  };
}

test('counts ordinary o200k text, leaves short and medium receipts untouched through 10,000 tokens', () => {
  assert.equal(SHORT_RESULT_TOKENS, 2000);
  assert.equal(tokenCount('<|endoftext|>'), 7);
  for (const n of [0, 1999, 2000, 2001, 9999, 10000]) {
    const message = receipt(' dog'.repeat(n));
    assert.equal(resultTokens(message), n);
    assert.equal(limitToolResult(message), message);
  }
  const over = receipt(' dog'.repeat(10001));
  const limited = limitToolResult(over);
  assert.ok(resultTokens(limited) <= 10000);
  assert.match(limited.content[0].text, /已截断/);
  assert.equal(limitToolResult(limited), limited);
});

test('keeps both ends of international text without splitting graphemes or changing the journal message', () => {
  const unit = '👨‍👩‍👦';
  const message = receipt('开始<|endoftext|>' + unit.repeat(2000) + 'fin 結束');
  message.isError = true;
  const original = structuredClone(message);
  const limited = limitToolResult(message);
  assert.ok(resultTokens(limited) <= 10000);
  const [head, tail] = limited.content[0].text.split('…[已截断]…');
  assert.ok(head.startsWith('开始<|endoftext|>') && head.endsWith(unit));
  assert.ok(tail.startsWith(unit) && tail.endsWith('fin 結束'));
  assert.deepEqual(message, original);
  assert.deepEqual({ ...limited, content: message.content }, original);
  assert.equal(limited.details, message.details);
});

test('reserves Pi image tokens while preserving the screenshot, snapshot and bounds', () => {
  const image = { type: 'image', mimeType: 'image/png', data: 'A'.repeat(100000) };
  const exact = receipt(' dog'.repeat(8800), image);
  assert.equal(resultTokens(exact), 10000);
  assert.equal(limitToolResult(exact), exact);
  const data = { screenshotMode: 'masked', snapshot: 'shot', imageWidth: 800, imageHeight: 600, readOnly: false,
    controls: [{ ref: 'r-1', imageBounds: { x: 8, y: 12, width: 20, height: 10 } }] };
  const message = receipt(JSON.stringify({ data, summary: ' dog'.repeat(8801) }), image);
  message.toolName = 'cdp_screenshot';
  const limited = limitToolResult(message);
  assert.ok(resultTokens(limited) <= 10000);
  assert.equal(limited.content[1], image);
  assert.deepEqual(JSON.parse(limited.content[0].text).data, data);
});

test('image visibility follows the current permission even for old receipts and repeated ids', () => {
  const cache = new Map();
  const image = { type: 'image', mimeType: 'image/png', data: 'AQ==' };
  for (const toolName of ['cdp_screenshot', 'cdp_segment', 'cdp_crop', 'cdp_inspect_control']) {
    for (const data of [{}, { snapshot: 'legacy' }, { screenshotMode: 'original' }, { action: { screenshotMode: 'original' } }]) {
      const message = { ...receipt(JSON.stringify({ data }), image), toolName };
      if (!Object.keys(data).length) delete message.details.rawScreenshot; // A pre-permission journal.
      assert.equal(limitToolResult(message, cache, true), message);
      const filtered = limitToolResult(message, cache);
      assert.equal(filtered.content.length, 1);
      assert.match(filtered.content[0].text, /imageOmitted/);
      assert.equal(message.content[1], image);
    }
    for (const data of [{ screenshotMode: 'masked' }, { action: { screenshotMode: 'masked' } }]) {
      const message = { ...receipt(JSON.stringify({ data }), image), toolName };
      delete message.details.rawScreenshot;
      assert.equal(limitToolResult(message, cache), message);
    }
  }
});

test('shortens only supported successful receipts and preserves the original records and warnings', () => {
  const extra = { notices: ['核对范围'], outcomes: [{ outcome: 'unknown' }] };
  const project = (toolName, result, isError = false) => {
    const text = JSON.stringify({ ...extra, ...result });
    const message = { ...receipt(text), toolName, isError };
    const projected = JSON.parse(limitToolResult(message).content[0].text);
    assert.equal(message.content[0].text, text);
    assert.deepEqual(projected.notices, extra.notices);
    assert.deepEqual(projected.outcomes, extra.outcomes);
    return projected;
  };
  const plan = { data: { steps: ['next'], progress: 'done' } };
  assert.deepEqual(project('update_plan', plan), { ...extra, success: true, remaining: 1 });
  assert.deepEqual(project('record_result_list', { data: [{ label: 'a' }], issues: ['check'] }),
    { ...extra, success: true, count: 1, issues: ['check'] });
  assert.deepEqual(project('update_plan', plan, true), { ...extra, ...plan });
  const field = { ref: 'r-1', label: '名称', value: 'AB' };
  const data = { observationId: 2, fieldOnly: true, action: { verified: true }, dispatched: false,
    observation: { status: 'observed', field, evidence: [] } };
  const page = { controls: [field] };
  for (const name of ['dom_fill', 'dom_select', 'dom_select_options', 'dom_selection', 'cdp_type']) {
    const result = { page, data };
    const projected = project(name, result);
    assert.ok(projected.pageOmitted && !projected.page);
    assert.equal(projected.data.dispatched, false);
    assert.equal(projected.data.action.verified, true);
    assert.equal(projected.data.observation.field.ref, field.ref);
    assert.equal(projected.data.observation.field.value, name === 'dom_selection' ? undefined : 'AB');
    assert.deepEqual(project(name, result, true).page, page);
    assert.deepEqual(project(name, { ...result, actionId: 'A1' }).page, page);
    assert.deepEqual(project(name, { page, data: { ...data, fieldOnly: false } }).page, page);
    assert.deepEqual(project(name, { page, data: { ...data, observation: { field, status: 'timed_out' } } }).page, page);
  }
  assert.deepEqual(project('dom_click', { page, data }).page, page);
});

test('compacts only a fully verified batch with unchanged surroundings', () => {
  const fields = [true, false].map((dispatched, i) => ({ ref: 'r-' + i, dispatched, verified: true }));
  const data = { observationId: 4, fieldOnly: true, dispatched: true, action: { fields, verified: true, dispatched: true },
    observation: { status: 'observed', evidence: ['不要复述的草稿'] } };
  const page = { text: '页面', controls: [{ value: '不要复述的草稿' }] };
  const project = patch => {
    const original = JSON.stringify({ data: { ...data, ...patch }, page });
    const message = { ...receipt(original), toolName: 'dom_fill_batch' };
    const projected = JSON.parse(limitToolResult(message).content[0].text);
    assert.equal(message.content[0].text, original);
    return projected;
  };
  const short = project({});
  assert.equal(short.pageOmitted, true);
  assert.deepEqual(short.data.action, data.action);
  assert.doesNotMatch(JSON.stringify(short), /不要复述/);
  assert.deepEqual(project({ fieldOnly: false }).page, page);
  assert.deepEqual(project({ action: { ...data.action, fields: [fields[0], { verified: false }] } }).page, page);
  assert.deepEqual(project({ action: { verified: true } }).page, page);
});

test('shares one budget across multiple text blocks without reordering them', () => {
  const message = receipt(' dog'.repeat(6000), { type: 'image', mimeType: 'image/png', data: 'AAA=' });
  const note = { type: 'text', text: '状态已核对' };
  message.content.push(note, { type: 'text', text: ' cat'.repeat(6000) });
  const limited = limitToolResult(message);
  assert.ok(resultTokens(limited) <= 10000);
  assert.match(limited.content[0].text, /^ dog.*已截断.* dog$/);
  assert.equal(limited.content[1], message.content[1]);
  assert.equal(limited.content[2], note);
  assert.match(limited.content[3].text, /^ cat.*已截断.* cat$/);
});

test('retains live and recalled DOM evidence, scroll receipts and actionable controls under the cap', () => {
  const area = { target: 's-test', top: 2040, max: 3111, height: 887 };
  const action = { target: area.target, moved: 680, atBottom: false };
  const control = { ref: 'r-1', role: 'switch', label: 'SSO', checked: true, rowHint: '第一项' };
  const page = {
    url: 'https://example.invalid/settings',
    text: '首行' + '超长网页\n"\\'.repeat(3000) + '末行',
    scrollAreas: [area], controls: [control], truncated: false,
  };
  for (const [name, value, extract] of [
    ['dom_scroll', { page, data: { observationId: 7, action } }, r => r.page],
    ['read_observation', { data: page }, r => r.data],
    ['read_operations', { data: { action, historicalPage: page } }, r => r.data.historicalPage],
  ]) {
    const message = receipt(JSON.stringify(value));
    message.toolName = name;
    const limited = limitToolResult(message);
    assert.ok(resultTokens(limited) <= 10000);
    const parsed = JSON.parse(limited.content[0].text);
    assert.equal(parsed.resultTruncated, true);
    const kept = extract(parsed);
    assert.match(kept.text, /^首行.*已截断.*末行$/s);
    const [prefix, suffix] = kept.text.split('…[已截断]…');
    assert.deepEqual(parsed.ranges, [{ section: 'text', offset: prefix.length,
      end: page.text.length - suffix.length, total: page.text.length }]);
    assert.deepEqual({ ...kept, text: page.text }, page);
    if (name === 'dom_scroll') assert.deepEqual(parsed.data, value.data);
  }
});

test('keeps complete controls at both ends and selected options in dense pages', () => {
  const selected = { label: '站点', value: 'active', selected: true };
  const options = Array.from({ length: 250 }, (_, i) => ({ label: '备选项' + i, value: String(i) }));
  options[125] = selected;
  const controls = Array.from({ length: 500 }, (_, i) => ({
    ref: 'r-' + i, label: '查看详情', role: 'button', rowHint: '行' + i + '内容'.repeat(100),
  }));
  controls[0] = { ref: 'r-select', options };
  const message = receipt(JSON.stringify({ page: { controls }, data: { observationId: 1 } }));
  const limited = limitToolResult(message);
  assert.ok(resultTokens(limited) <= 10000);
  const parsed = JSON.parse(limited.content[0].text);
  const kept = parsed.page.controls;
  assert.deepEqual(parsed.ranges, [{ section: 'controls', offset: Math.ceil(kept.length / 2),
    end: controls.length - Math.floor(kept.length / 2), total: controls.length }]);
  assert.equal(parsed.recovery.read, 'read_result_range');
  const smaller = limitToolResult(limited, undefined, false, 800);
  assert.ok(resultTokens(smaller) <= 800);
  const local = JSON.parse(smaller.content[0].text);
  assert.equal(local.recovery.observationId, 1);
  assert.deepEqual(local.ranges, [{ section: 'controls', offset: Math.ceil(local.page.controls.length / 2),
    end: controls.length - Math.floor(local.page.controls.length / 2), total: controls.length }]);
  assert.equal(kept[0].ref, 'r-select');
  assert.deepEqual(kept[0].options.find(o => o.selected), selected);
  assert.equal(kept.at(-1).ref, 'r-499');
  assert.equal(kept.at(-1).label, '查看详情');
});

test('cloned receipts share work without reusing another call’s content or image allowance', () => {
  const cache = new Map();
  const plain = receipt(' dog'.repeat(10001));
  const withImage = receipt(plain.content[0].text, { type: 'image', mimeType: 'image/png', data: 'AQ==' });
  const first = limitToolResult(plain, cache);
  const copy = structuredClone(plain);
  copy.toolCallId = 'new-call';
  const second = limitToolResult(copy, cache);
  assert.deepEqual(first.content, second.content);
  assert.equal(second.toolCallId, 'new-call');
  const smaller = limitToolResult(withImage, cache);
  assert.ok(resultTokens(smaller) <= 10000);
  assert.ok(smaller.content[0].text.length < first.content[0].text.length);
  assert.deepEqual(limitToolResult(plain, cache), first);
  const other = receipt('不同页面');
  assert.equal(limitToolResult(other, cache), other);
});

test('large structured tables keep column positions aligned when whole rows are omitted', () => {
  const columns = Array.from({ length: 60 }, (_, i) => 'column-' + i);
  const rows = Array.from({ length: 75 }, (_, index) => ({ index, cells: columns.map(c => c + '-' + index) }));
  const message = receipt(JSON.stringify({ page: { tables: [{ columns, rows }] } }));
  const limited = limitToolResult(message);
  const parsed = JSON.parse(limited.content[0].text);
  assert.ok(resultTokens(limited) <= 10000 && parsed.resultTruncated);
  const [table] = parsed.page.tables;
  assert.deepEqual(parsed.ranges, [{ section: 'tables[0].rows', offset: Math.ceil(table.rows.length / 2),
    end: rows.length - Math.floor(table.rows.length / 2), total: rows.length }]);
  assert.deepEqual(table.columns, columns);
  assert.ok(table.rows.length > 0 && table.rows.length < rows.length);
  for (const row of table.rows) assert.deepEqual(row, rows[row.index]);
});
