import { defineUnlistedScript } from 'wxt/utils/define-unlisted-script';
import type { KernelWorld } from '../browser/page';
import { runPageOperation } from '../browser/kernel';

// Installed only by bindTab in this extension's isolated world. The page has
// no message port, DOM event or main-world function with which to invoke it.
export default defineUnlistedScript(() => {
  (globalThis as KernelWorld).__tabPilotKernelV1 = runPageOperation;
});
