// The host owns the clock. A tool may use the supplied deadline locally but
// cannot grant itself more time, even if a new panel attaches.
export type BudgetSnapshot = {
  round: number;
  callLimit: number;
  timeLimitMs: number;
  deadline: number;
  phase: 'normal' | 'warning' | 'closing';
};

export const minute = 60_000;
export const initialCalls = 100;
export const initialTime = 15 * minute;
export const maxCalls = 300;
export const maxTime = 30 * minute;
export const warningRatio = 0.8;

export function timeoutMessage(timeLimitMs: number) {
  return '本轮已达到 ' + timeLimitMs / minute + ' 分钟执行时限，已记录的进度可在对话中查阅。';
}

export function budgetStatus({ phase, callLimit, timeLimitMs }: BudgetSnapshot) {
  const limits = callLimit + ' 次模型调用、' + timeLimitMs / minute + ' 分钟';
  if (phase === 'closing') return '正在汇总已核实的结果';
  if (phase === 'warning') return '本轮调用次数或执行时间已用到 ' + warningRatio * 100 + '% 以上，上限为 ' + limits;
  if (callLimit > initialCalls || timeLimitMs > initialTime) return '本轮预算已延长至 ' + limits;
}
