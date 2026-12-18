import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { contentText } from '@earendil-works/pi-ai';
import { PiService } from '../dist/pi-session.js';
import { tokenCount } from '../dist/tool-result.js';
import { fixtureRoute } from '../../tests/pi-provider.mjs';

const options = {
  instructions: '按需查看',
  active: ['dom_observe'],
  tools: [{ name: 'dom_observe', description: '查看', parameters: {
    type: 'object', properties: {}, required: [], additionalProperties: false,
  } }],
};
const userText = req => req.messages.filter(m => m.role === 'user').map(m => contentText(m.content)).join('\n');
const receipts = req => req.messages.filter(m => m.role === 'toolResult').map(m => contentText(m.content));
const short = ' foo'.repeat(2000);
const medium = ' bar'.repeat(2001);
const exact = ' baz'.repeat(10000);
const large = '例'.repeat(10001);
// Combined with the fixture's reported usage, cross Pi's 36k threshold.
// This newest pair alone fills Pi's 16k estimated tail, forcing a split.
const pressure = ' context'.repeat(8500);

function fixture(t, failSummary = false) {
  const root = mkdtempSync(path.join(tmpdir(), 'tp-compact-'));
  const profile = crypto.randomUUID();
  const normal = [], summaries = [], reviews = [], calls = [];
  const route = fixtureRoute(async req => {
    if (!req.tools.length) {
      if (userText(req).endsWith('复核上一条候选答复并直接给出最终答复。')) {
        reviews.push(req);
        return { text: '已复核' };
      }
      summaries.push(userText(req));
      if (failSummary) throw new Error('fixture summary failed');
      return { text: '压缩摘要-' + summaries.length };
    }
    normal.push(req);
    const call = calls.shift();
    return call ? { name: 'dom_observe', id: call.id, tokens: call.text === pressure ? 22000 : 250 }
      : { text: '已查看' };
  }, 48000);
  let service = new PiService(root, profile, route);
  const { id } = service.history.createConversation();
  t.after(() => {
    service.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  let count = 0;
  async function turn(texts, review = false) {
    const runId = service.history.startRun(id, '查询-' + (++count)).id;
    calls.push(...texts.map((text, i) => ({ id: 'read-' + count + '-' + i, text })));
    let event = await service.request('pi.next', { runId, options: { ...options, review } });
    for (const text of texts) {
      assert.equal(event.type, 'tool');
      event = await service.request('pi.next', {
        runId, active: options.active, receipt: { id: event.id, text },
      });
    }
    assert.equal(event.type, 'answer');
    service.history.finishWithReply(runId, event.text, { status: 'completed' });
    return service.history.manager(runId);
  }
  function restart() {
    service.shutdown();
    service = new PiService(root, profile, route);
  }
  return { turn, restart, normal, reviews, summaries };
}

test('limits each receipt on normal calls, review and restart without summarizing or rewriting Pi history', async t => {
  const { turn, restart, normal, reviews, summaries } = fixture(t);
  const originals = [short, medium, exact, large];
  assert.deepEqual(originals.map(tokenCount), [2000, 2001, 10000, 10001]);
  const manager = await turn(originals, true);
  const sent = receipts(normal.at(-1));
  assert.deepEqual(sent.slice(0, 3), originals.slice(0, 3));
  assert.ok(tokenCount(sent[3]) <= 10000);
  assert.match(sent[3], /已截断/);
  assert.deepEqual(receipts(reviews[0]), sent);
  assert.deepEqual(receipts(manager.buildSessionProjection()), originals);
  assert.equal(manager.getEntries().filter(e => e.type === 'context_edit').length, 1); // Reviewed answer only.
  restart();
  await turn([]);
  assert.deepEqual(receipts(normal.at(-1)), sent);
  assert.equal(summaries.length, 0);
});

test('Pi compacts both sides of a split, preserves short results verbatim through another compaction', async t => {
  const { turn, restart, normal, summaries } = fixture(t);
  await turn([short, medium, exact]);
  const manager = await turn([large, pressure]);
  assert.equal(summaries.length, 2);
  assert.ok(!summaries[0].includes(short));
  assert.ok(summaries[0].includes(medium));
  assert.ok(summaries[0].includes(exact));
  const clipped = receipts(normal.at(-2)).at(-1);
  assert.match(clipped, /已截断/);
  assert.ok(summaries[1].includes(clipped));
  assert.ok(!summaries[1].includes(large));
  assert.ok(!summaries.join('').includes(pressure));
  const checkpoint = manager.getEntries().findLast(e => e.type === 'compaction');
  assert.ok(checkpoint.summary.includes(short));
  assert.match(checkpoint.summary, /压缩摘要-1[\s\S]*压缩摘要-2/);
  assert.ok(userText(normal.at(-1)).includes(short));
  assert.deepEqual(receipts(normal.at(-1)), [pressure]);
  const messages = manager.getEntries().filter(e => e.type === 'message').map(e => e.message);
  assert.deepEqual(receipts({ messages }), [short, medium, exact, large, pressure]);
  restart();
  await turn([pressure]);
  assert.ok(summaries.length > 2);
  assert.ok(!summaries.slice(2).join('').includes(short));
  assert.equal(userText(normal.at(-1)).split(short).length, 2);
});

test('a failed summary cannot fall back to a second model call or commit a broken checkpoint', async t => {
  const { turn, summaries, normal } = fixture(t, true);
  await turn([short, medium]);
  const manager = await turn([pressure]);
  assert.equal(summaries.length, 1);
  assert.equal(manager.getEntries().some(e => e.type === 'compaction'), false);
  assert.deepEqual(receipts(normal.at(-1)), [short, medium, pressure]);
});

test('keeps individual short receipts intact when their combined size exceeds the remaining window', async t => {
  const { turn, normal, summaries } = fixture(t);
  const evidence = Array.from({ length: 11 }, (_, i) => 'status-' + i + ' foo'.repeat(1980));
  await turn(evidence);
  const manager = await turn([pressure]);
  const after = userText(normal.at(-1));
  assert.match(after, /超出上下文窗口/);
  assert.ok(!after.includes(evidence[0]));
  assert.ok(after.includes(evidence.at(-1)));
  for (const text of evidence) {
    assert.ok(!summaries.join('').includes(text));
    if (after.includes(text.slice(0, 64))) assert.ok(after.includes(text));
  }
  const messages = manager.getEntries().filter(e => e.type === 'message').map(e => e.message);
  assert.deepEqual(receipts({ messages }), [...evidence, pressure]);
});
