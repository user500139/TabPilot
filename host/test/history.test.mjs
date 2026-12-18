import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PiHistory } from '../dist/history.js';

const descriptor = { fingerprint: 'a'.repeat(64) };
const key = 'b'.repeat(64);

function interrupted(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'tp-journal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = crypto.randomUUID();
  const open = () => new PiHistory(root, profile);
  const db = open();
  const conversation = db.createConversation().id;
  const source = db.startRun(conversation, '提交').id;
  db.updateRun(source, { tabId: 1 });
  db.reserveAction(source, 'send', 'dom_click', descriptor);
  db.reserveAction(source, 'later', 'dom_observe', descriptor);
  assert.equal(db.beginDispatched(source, 'send', key), true);
  db.updateRun(source, { status: 'uncertain', detail: '正在核对' });
  return { db, open, source, conversation };
}

test('a stopped run still owns its in-flight tab lock until the receipt arrives, even under cache pressure', t => {
  const { db, source } = interrupted(t);
  for (let i = 0; i < 10; i++) db.createConversation();
  const next = db.startRun(db.createConversation().id, '查看').id;
  db.updateRun(next, { tabId: 1 });
  db.reserveAction(next, 'read', 'dom_observe', descriptor);
  assert.equal(db.beginDispatched(next, 'read'), false);
  db.markAction(source, 'send', 'succeeded');
  assert.equal(db.beginDispatched(next, 'read'), true);
});

test('restart releases orphaned dispatches in a closed run without forgetting possible submissions', t => {
  const { open, source, conversation } = interrupted(t);
  const db = open();
  const next = db.startRun(conversation, '核对').id;
  assert.deepEqual(db.listActions(source).map(a => a.status), ['unknown', 'rejected']);
  assert.equal(db.getRun(source).detail, '正在核对');
  db.updateRun(next, { tabId: 1 });
  db.reserveAction(next, 'read', 'dom_observe', descriptor);
  assert.equal(db.beginDispatched(next, 'read'), true);
  db.markAction(next, 'read', 'succeeded');
  assert.equal(db.hasPriorSubmission(next, key), true);
  db.reserveAction(next, 'repeat', 'dom_click', descriptor);
  assert.equal(db.beginDispatched(next, 'repeat', key), false);
  assert.equal(db.beginDispatched(next, 'repeat', key, true), true);
});

test('action diagnostics redact mirrored values even when the sensitive field itself is omitted', t => {
  const { db, source } = interrupted(t);
  const secret = crypto.randomUUID();
  const { result } = db.markAction(source, 'send', 'succeeded', {
    summary: '显示了 ' + secret,
    target: { label: '发送', ref: 'r-secret' },
    screenshot: 'data:image/png;base64,eA==',
    password: secret,
  });
  assert.deepEqual(result, { summary: '显示了 [已隐藏]', target: { label: '发送' } });
});
