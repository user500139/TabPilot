import { isActivationTool } from '../effects';
import type { Args } from '../tools';
import { controlsSelector, disabled, trim, type PageView } from './dom';
import { isEditor, readValue } from './edit';
import { privateSelector } from './privacy';
import { fail, type PageState } from './state';

// Match a command, not a word embedded in a folder, record or table value.
// The model can additionally flag effects whose wording we don't recognize.
export function intent(raw: string, command = false): 'commit' | 'lookup' | undefined {
  const label = trim(raw.normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/g, ''), 200);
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

function classify(view: PageView, el: HTMLElement, name: string, args: Args) {
  const { safe, fieldLabel, customControl } = view;
  const form = (el as HTMLInputElement).form || el.closest('form');
  const enter = name === 'cdp_key' && args.key === 'Enter';
  const activate = name !== 'cdp_key' || enter || args.key === 'Space';
  const submits = (e: Element) => (e instanceof HTMLButtonElement && e.type === 'submit') ||
    (e instanceof HTMLInputElement && (e.type === 'submit' || e.type === 'image'));
  // Enter in a text field activates the form's default submitter, which
  // may be outside <form>. Use that same identity for clicks and Enter.
  const implicit = form && enter && el instanceof HTMLInputElement &&
    /^(?:text|search|email|number|tel|url|date|time|month|week|datetime-local)$/.test(el.type);
  const submitter = implicit
    ? Array.from(document.querySelectorAll<HTMLElement>('button,input')).find(e =>
        submits(e) && (e as HTMLInputElement).form === form) ?? el
    : el;
  const nativeSubmit = !!form && activate && (implicit || submits(submitter));
  const label = trim(safe(fieldLabel(submitter)), 160);
  const signals = [label, submitter.title, submitter.getAttribute('data-action') || ''];
  if (submitter.matches('button,a,[role=button],[role=menuitem],[role=tab]') && !submitter.querySelector(privateSelector))
    signals.push(submitter.innerText);
  if (submitter instanceof HTMLInputElement && /^(button|submit|image)$/.test(submitter.type))
    signals.push(submitter.value, submitter.alt);
  const command = submitter.matches('button,[role=button],[role=menuitem],input[type=button],input[type=submit]') ||
    customControl(submitter);
  const intents = signals.filter(Boolean).map(s => intent(s, command));
  const link = el instanceof HTMLAnchorElement && el.hasAttribute('href') ? el : null;
  const destination = link?.href || (nativeSubmit && submitter.hasAttribute('formaction')
    ? (submitter as HTMLButtonElement).formAction : form?.action);
  const endpoint = (nativeSubmit || link) && destination && new URL(destination, location.href);
  const destructiveRoute = endpoint && (/(?:^|\/)(?:submit|delete|send|save|remove|pay|checkout)\/?$/i.test(endpoint.pathname)
    || intent(endpoint.searchParams.get('action') || '') === 'commit');
  // A search field alone does not make every submitter a query.
  const search = intents.includes('lookup') || !!form && (implicit && submitter === el || !submitter.innerText?.trim()) &&
    (form.matches('[role=search]') || !!form.querySelector('input[type=search],[role=searchbox]'));
  // A model signal only adds risk. Navigation semantics never override a
  // submit button, an imperative verb or a destructive destination.
  const commit = args.externalEffect === true || (activate && (intents.includes('commit') ||
    !!destructiveRoute || (nativeSubmit && !search)));
  const navigation = !!link || intents.includes('lookup') ||
    (nativeSubmit && search) || el.matches('[role=tab],[role=link],summary') ||
    !!el.closest('nav,[role=navigation],[role=tablist]');
  const adjustment = name === 'cdp_drag' && el.matches('canvas,input[type="range"],[role="slider"]') ||
    name === 'cdp_key' && !activate && el.matches('input,textarea,select,[contenteditable],[role="slider"],[role="combobox"]') ||
    el.matches('input[type="checkbox"],input[type="radio"],select,[role="checkbox"]');
  const operation = signals.find(s => s && intent(s, command) === 'commit');
  return { commit, submitter, label, form, destination, operation, simple: !nativeSubmit && (navigation || adjustment) };
}

type Approval = {
  confirmation: string | null;
  submissionKeyMaterial?: string;
  // This snapshot can contain hidden fields. Never include it in the kernel reply.
  submission?: PageState['prepared'];
};

export function reviewAction(view: PageView, el: HTMLElement | undefined, args: Args): Approval {
  const { inViewport, isPrivate, safe, publicUrl, fieldLabel, rowContext } = view;
  const name = String(args.action);
  // A drag starts with a pointer press and may also hit a submitter.
  const activation = name === 'cdp_drag' || isActivationTool(name);
  if (!el || !activation) return { confirmation: null };
  const { commit, submitter, label, form, destination, operation, simple } = classify(view, el, name, args);
  const heading = '允许在 ' + location.origin + ' 执行 ' + name + '（' + trim(safe(fieldLabel(el)), 160) + '）？';
  const coordinates = args.stamp
    ? '\n坐标 ' + [args.x, args.y, args.endX, args.endY].filter(n => n !== undefined).join(', ')
    : '';
  const key = args.key ? '\n按键 ' + args.key : '';
  const title = heading + coordinates + key;
  if (!commit && simple) return { confirmation: args.confirmBeforeAction ? title : null };

  const container = el.closest('[role="form"],[role="dialog"],dialog,fieldset');
  const nearby = form
    ? [...form.elements, ...Array.from(form.querySelectorAll<HTMLElement>('[contenteditable]')).filter(isEditor)]
    : Array.from((container ?? document).querySelectorAll<HTMLElement>(controlsSelector))
        .filter(e => !!container || ((e as HTMLInputElement).form == null && inViewport(e)));
  const fields = nearby.filter(
    (e): e is HTMLElement =>
      e instanceof HTMLElement &&
      !e.matches('input[type="hidden"],button,input[type="submit"]') &&
      readValue(e) !== undefined,
  );
  if (fields.some(isPrivate)) fail('privacy', '操作涉及受保护的表单字段，请在网页中手动处理');
  if (!commit && !args.confirmBeforeAction) return { confirmation: null };
  const details = fields.map(f => safe(fieldLabel(f)) + ' = ' + safe(readValue(f) ?? ''));
  let submissionKeyMaterial: string | undefined;
  let submission: PageState['prepared'];
  if (commit) {
    const row = rowContext(submitter);
    const target = publicUrl(destination || location.href);
    // A nearby search box or navigation filter belongs to a different
    // operation. Keep it in the immediate approval snapshot, not its key.
    const effectFields = form || container ? details : details.filter((_, i) => {
      const f = fields[i]!;
      return !disabled(f) && !f.matches('input[type=search],[role=searchbox]') &&
        !f.closest('nav,search,[role=navigation],[role=search]') && intent(fieldLabel(f)) !== 'lookup';
    });
    // Exclude transient DOM refs and coordinates from submission identity.
    submissionKeyMaterial = JSON.stringify({
      origin: location.origin,
      target,
      label: safe(label),
      fields: effectFields,
      ...(row && { row: row.key ?? row.hint }),
    });
    const snapshot = JSON.stringify([
      submissionKeyMaterial, location.href, destination, form?.method, form?.target,
      submitter.getAttribute('formmethod'), submitter.getAttribute('formtarget'),
      submitter.getAttribute('name'), submitter.getAttribute('value'),
      submitter.getAttribute('data-action'),
      fields.map(f => [f.getAttribute('name'), readValue(f)]),
      form && Array.from(form.elements).filter(e => e.matches('input[type=hidden]'))
        .map(e => [(e as HTMLInputElement).name, (e as HTMLInputElement).value]),
    ]);
    submission = { target: el, submitter, form, snapshot };
    if (submitter !== el || (operation && operation !== label))
      details.unshift('提交控件 ' + trim(safe(operation || label), 160));
    if (row?.hint) details.unshift('目标行 ' + row.hint);
    if (destination && target) details.unshift('操作地址 ' + target);
  }
  const result = [title, ...details].join('\n');
  if (result.length > 12000) fail('permission', '表单内容超过确认预览长度，请手动处理');
  return { confirmation: result, submissionKeyMaterial, submission };
}

// Check the complete local snapshot as well as the human-readable preview.
// This is the same comparison at preflight, after focus and in the event gate.
export function verifyApproval(result: Approval, approved: string | null, prior: PageState['prepared']) {
  const current = result.submission;
  if (current && (prior?.target !== current.target || prior.submitter !== current.submitter ||
      prior.form !== current.form || prior.snapshot !== current.snapshot))
    fail('confirmation', '提交目标或内容已变化，请重新确认');
  if (result.confirmation !== approved) fail('confirmation', '需按当前内容重新确认');
}
