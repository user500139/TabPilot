import { isActivationTool } from '../effects';
import type { Args } from '../tools';
import { controlsSelector, disabled, trim, type PageView } from './dom';
import { isEditor, readValue } from './edit';
import { hidden } from '../../../host/src/shared/mask';
import { privateSelector } from './privacy';
import { fail, type PageState } from './state';
import { isElement } from './tree';
import { commitsAt, intent } from './intent';

export { intent };

function classify(view: PageView, el: HTMLElement, name: string, args: Args) {
  const { safe, fieldLabel, customControl } = view;
  const form = (el as HTMLInputElement).form || el.closest('form');
  const keyboard = name === 'cdp_key' || name === 'cdp_shortcut';
  const enter = keyboard && args.key === 'Enter';
  const activate = !keyboard || enter || args.key === 'Space';
  const submits = (e: Element) => (isElement(e, HTMLButtonElement) && e.type === 'submit') ||
    (isElement(e, HTMLInputElement) && (e.type === 'submit' || e.type === 'image'));
  // Enter in a text field activates the form's default submitter, which
  // may be outside <form>. Use that same identity for clicks and Enter.
  const implicit = form && enter && isElement(el, HTMLInputElement) &&
    /^(?:text|search|email|password|number|tel|url|date|time|month|week|datetime-local)$/.test(el.type);
  const submitter = implicit
    ? Array.from((form.getRootNode() as Document | ShadowRoot).querySelectorAll<HTMLElement>('button,input')).find(e =>
        submits(e) && (e as HTMLInputElement).form === form) ?? el
    : el;
  const nativeSubmit = !!form && activate && (implicit || submits(submitter));
  const label = trim(safe(fieldLabel(submitter)), 160);
  const signals = [label, submitter.title, submitter.getAttribute('data-action') || ''];
  if (submitter.matches('button,a,[role=button],[role=menuitem],[role=tab]') && !submitter.querySelector(privateSelector))
    signals.push(submitter.innerText);
  if (isElement(submitter, HTMLInputElement) && /^(button|submit|image)$/.test(submitter.type))
    signals.push(submitter.value, submitter.alt);
  const command = submitter.matches('button,[role=button],[role=menuitem],input[type=button],input[type=submit]') ||
    customControl(submitter);
  const intents = signals.filter(Boolean).map(s => intent(s, command));
  const link = isElement(el, HTMLAnchorElement) && el.hasAttribute('href') ? el : null;
  const destination = link?.href || (nativeSubmit && submitter.hasAttribute('formaction')
    ? (submitter as HTMLButtonElement).formAction : form?.action);
  const endpoint = (nativeSubmit || link) && destination && new URL(destination, location.href);
  const destructiveRoute = endpoint && commitsAt(endpoint);
  // A search field alone does not make every submitter a query.
  const search = intents.includes('lookup') || !!form && (implicit && submitter === el || !submitter.innerText?.trim()) &&
    (form.matches('[role=search]') || !!form.querySelector('input[type=search],[role=searchbox]'));
  // A model signal only adds risk. Navigation semantics never override a
  // submit button, an imperative verb or a destructive destination.
  const shortcutSubmit = name === 'cdp_shortcut' && enter &&
    (args.modifiers as string[]).some(m => m === 'Control' || m === 'Meta');
  const removesItem = keyboard && args.key === 'Delete' && !el.matches('input,textarea,[contenteditable],[role=textbox]');
  const commit = ['dom_upload', 'cdp_dialog', 'cdp_download'].includes(name) ||
    args.externalEffect === true || shortcutSubmit || removesItem || (activate && (intents.includes('commit') ||
    !!destructiveRoute || (nativeSubmit && !search)));
  const navigation = !!link || intents.includes('lookup') ||
    (nativeSubmit && search) || el.matches('[role=tab],[role=link],summary') ||
    !!el.closest('nav,[role=navigation],[role=tablist]');
  const adjustment = name === 'cdp_drag' && el.matches('canvas,input[type="range"],[role="slider"]') ||
    keyboard && !activate && el.matches('input,textarea,select,[contenteditable],[role="slider"],[role="combobox"]') ||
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
  // A double-click sends two trusted clicks. Never turn one approval into two submissions.
  if (name === 'cdp_double_click' && commit) fail('confirmation', '提交操作不能使用双击，请核对后单击一次');
  const heading = '允许在 ' + location.origin + ' 执行 ' + name + '（' + trim(safe(fieldLabel(el)), 160) + '）？';
  const coordinates = args.stamp
    ? '\n坐标 ' + [args.x, args.y, args.endX, args.endY].filter(n => n !== undefined).join(', ')
    : '';
  const key = args.key ? '\n按键 ' + [...(args.modifiers as string[] ?? []), args.key].join('+') : '';
  let title = heading + coordinates + key;
  if (name === 'dom_upload') title += '\n将所选文件交给此网页，网页可能立即上传。' +
    ((el as HTMLInputElement).multiple ? '可选择多个文件。' : '请选择一个文件。');
  if (name === 'cdp_download') title += '\n将单击此控件下载文件，由浏览器保存。不会打开文件。';
  if (name === 'cdp_dialog') {
    if (safe(String(args.expected)) !== args.expected || safe(String(args.response)) !== args.response)
      fail('permission', '请手动处理包含凭证的原生弹窗');
    title += '\n单击一次，仅处理与以下内容完全匹配的 ' + args.kind + ' 弹窗。' +
      '\n预期文字 ' + JSON.stringify(args.expected) + '\n操作 ' + (args.accept ? '确定' : '取消');
    if (args.kind === 'prompt' && args.accept) title += '\n输入 ' + JSON.stringify(args.response);
  }
  if (!commit && (simple || !args.confirmBeforeAction))
    return { confirmation: args.confirmBeforeAction ? title : null };

  const container = el.closest('[role="form"],[role="dialog"],dialog,fieldset');
  const nearby = form
    ? [...form.elements, ...Array.from(form.querySelectorAll<HTMLElement>('[contenteditable]')).filter(isEditor)]
    : Array.from((container ?? el.getRootNode() as Document | ShadowRoot).querySelectorAll<HTMLElement>(controlsSelector))
        .filter(e => !!container || ((e as HTMLInputElement).form == null && inViewport(e)));
  const fields = nearby.filter(
    (e): e is HTMLElement =>
      isElement(e, HTMLElement) &&
      !e.matches('input[type="hidden"],button,input[type="submit"]') &&
      readValue(e) !== undefined,
  );
  // Mask credentials in the preview and fingerprint. Raw values stay in
  // the isolated snapshot below so a change still invalidates approval.
  const details = fields.map(f => safe(fieldLabel(f)) + ' = ' + (isPrivate(f) ? hidden : safe(readValue(f) ?? '')));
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
      name === 'cdp_dialog' ? [name, args.kind, args.expected, args.accept, args.response] :
        name === 'cdp_download' ? [name, el.getAttribute('download')] : null,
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
