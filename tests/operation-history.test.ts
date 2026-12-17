import { beforeEach, expect, it } from 'vitest';
import { reopen } from './pi-harness';
import { historyStore as db } from '../extension/history';
import { readOperations } from '../extension/history/operations';
import { checkArgs } from '../extension/browser/tools';

let cid: string;
beforeEach(async () => {
  cid = (await db.createConversation()).id;
});

it('recovers historical failures after reopening Pi without a final answer', async () => {
  const first = await db.startRun(cid, '查前两项');
  await db.reserveAction(first.id, 'a', 'dom_scroll', {delta:702});
  await db.beginDispatched(first.id, 'a');
  await db.markAction(first.id, 'a', 'succeeded', {summary:'已读取操作后的页面',progress:{outcome:'unchanged'}});
  await db.reserveAction(first.id, 'b', 'cdp_key', {ref:'old-ref', key:'End'});
  const detail = '需要在已授权标签页内打开 HTTP/HTTPS 链接';
  await db.markAction(first.id, 'b', 'failed', {summary:detail});
  await db.updateRun(first.id, {status:'paused', detail});
  reopen();
  const current = await db.startRun(cid, '这是啥意思');
  const [message] = await db.listMessages(cid);
  expect(await readOperations(db,current,message.id,1)).toMatchObject({action:{delta:702,change:'unchanged'}});
  const error = await readOperations(db,current,message.id,2);
  expect(error).toMatchObject({status:'paused',detail,action:{tool:'cdp_key',status:'failed',key:'End'}});
  expect(JSON.stringify(error)).not.toMatch(/old-ref|fingerprint|runId/);
  const foreign = await db.startRun((await db.createConversation()).id,'其他对话');
  await expect(readOperations(db,foreign,message.id,1)).rejects.toThrow();
});

it('retains model notes and the interrupted delivery state without persisting draft inputs', async () => {
  const first = await db.startRun(cid, '查第一项');
  await db.reserveAction(first.id, 'z', 'update_plan', {}, 1);
  await db.beginDispatched(first.id, 'z');
  await db.markAction(first.id, 'z', 'succeeded', {note:{progress:'第一项 501', steps:['查第二项']}});
  await db.reserveAction(first.id, 'a', 'dom_fill', {value:'private-draft'}, 2);
  await db.beginDispatched(first.id, 'a');
  reopen();
  const current = await db.startRun(cid, '刚才执行到哪了');
  const [message] = await db.listMessages(cid);
  const ops = await readOperations(db,current,message.id,0);
  expect(ops).toMatchObject({status:'uncertain',count:2});
  expect(JSON.stringify(await readOperations(db,current,message.id,1))).toContain('第一项 501');
  expect(JSON.stringify(await readOperations(db,current,message.id,2))).not.toContain('private-draft');
});

it('rejects arbitrary selectors, stale control handles and invalid deltas as scroll arguments', () => {
  expect(()=>checkArgs('dom_scroll', {waitForText:[], delta:50})).toThrow(/target/);
  for (const target of ['document','s-'+'a'.repeat(24)]) expect(()=>checkArgs('dom_scroll',{waitForText:[],delta:-55,target})).not.toThrow();
  for (const target of ['body','r-abc123456','',null]) expect(()=>checkArgs('dom_scroll',{waitForText:[],delta:55,target})).toThrow();
  for (const delta of [Infinity,-5000,NaN]) expect(()=>checkArgs('dom_scroll',{waitForText:[],delta,target:'document'})).toThrow();
});
