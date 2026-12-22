// Match a command, not a word embedded in a folder, record or table value.
// The model can additionally flag effects whose wording we don't recognize.
export function intent(raw: string, command = false): 'commit' | 'lookup' | undefined {
  const label = raw.normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (/^(搜索|查询|查找|筛选|应用筛选|过滤|排序|升序|降序|下一页|上一页|search|find|filter|apply filters?|sort|next page|previous page)$/i.test(label))
    return 'lookup';
  const compact = label.replace(/\s+/g, '').replace(/\([^)]{1,16}\)$/, '');
  const words = label.replace(/[-_]+/g, ' ');
  const action = /^(?:立即|重新|再次|批量|永久|彻底|一键|定时)?(?:提交|报名|发送|购买|支付|确认|保存|删除|注销|移除|下单|付款|结算|转账|发布|投递|退订|撤回|清空){1,2}(.*)$/.exec(compact);
  const object = action?.[1] ?? '';
  if (action && (!object || command && /^(?:(?:邮件|消息|订单|申请|表单|文件|账号|账户|内容|草稿|更改)$|所选|当前|全部|[¥$€£]?\d)/.test(object)) ||
      /^(?:confirm|submit|register|checkout|purchase|pay|send|resend|save|delete|remove|buy|publish|unsubscribe|place order|check out)\b/i.test(words) ||
      /\b(?:submit|pay|send|save|delete|remove) now$/i.test(words)) return 'commit';
}

export function commitsAt(endpoint: URL) {
  return /(?:^|\/)(?:submit|delete|send|save|remove|pay|checkout)\/?$/i.test(endpoint.pathname)
    || intent(endpoint.searchParams.get('action') || '') === 'commit';
}
