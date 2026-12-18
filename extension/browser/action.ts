import { BrowserActionError, page, type Binding } from './document';
import type { ClickReceipt } from './page';
import type { Args } from './tools';

export interface BrowserResult {
  summary: string;
  receipt?: ClickReceipt;
  data?: unknown;
  image?: string;
}

export const unknownResult = () =>
  new BrowserActionError('unknown_result', '操作可能已发出，结果待核对，请先观察页面或查询回执');

// Only a successful arm installs a gate. Once armed, even cancellation during
// preflight must revoke it. A blocked event takes precedence over a transport error.
export async function withInputGate<T>(
  binding: Binding, mode: 'arm_gate' | 'arm_click', args: Args, approval: string | null,
  dispatch: () => Promise<T>,
) {
  await page(binding, mode, args, approval);
  try {
    return await dispatch();
  } finally {
    await page(binding, 'clear_gate').catch(error => {
      // A successful input can navigate away from this document.
      if (error instanceof BrowserActionError && error.code === 'confirmation') throw error;
    });
  }
}
