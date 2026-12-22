import { validFiles } from '../upload';
import { fail } from './state';

export function attachFiles(input: HTMLInputElement, files: unknown) {
  if (!validFiles(files) || (!input.multiple && files.length !== 1))
    fail('permission', '请从侧栏选择与上传控件匹配的文件');
  const win = input.ownerDocument.defaultView!;
  const transfer = new win.DataTransfer();
  for (const file of files) {
    const bytes = Uint8Array.from(atob(file.data), c => c.charCodeAt(0));
    transfer.items.add(new win.File([bytes], file.name, { type: file.type }));
  }
  input.files = transfer.files;
  if (input.files.length !== files.length) fail('edit_unverified', '文件未全部选中');
  input.dispatchEvent(new win.Event('input', { bubbles: true, composed: true }));
  input.dispatchEvent(new win.Event('change', { bubbles: true }));
  return { dispatched: true, attached: files.length };
}
