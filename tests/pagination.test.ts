import { describe, expect, it, vi } from 'vitest';
import type { Control, PageObservation } from '../extension/browser/page';
import { numberedNext, recognizePagination } from '../extension/browser/pagination';

function observation(labels: string[], number = 4) {
  const controls: Control[] = labels.map((label, i) => ({
    role: 'clickable', label, disabled: false, ref: 'item-' + i,
  }));
  const view: Pick<PageObservation, 'controls' | 'url' | 'pagination'> = {
    controls, url: 'https://test.invalid/catalog#/list?currentPage=' + number,
  };
  return view;
}

describe('projected page controls', () => {
  const strip = ['Previous', '1', '…', '3', '4', '5', '12', 'Next'];
  it('needs one ordered group with a neighbor of the current page and a live target', () => {
    const view = observation(['Details', ...strip, 'Search']);
    const target = view.controls.at(-2)!;
    expect(numberedNext(view)?.control).toBe(target);
    expect(target.pager).toBeUndefined();
    const inspect = vi.fn(() => ({ disabled: false }));
    recognizePagination(view, inspect);
    expect(inspect).toHaveBeenCalledOnce();
    expect(inspect).toHaveBeenCalledWith(target, view.controls.slice(1, -1));
    expect(target.pager).toEqual({ page: 4 });
    expect(view.pagination).toEqual({ page: 4 });
  });

  it('cannot upgrade unsafe or contradictory targets, and preserves disabled state', () => {
    const view = observation(['上一页', '3', '4', '下一页']);
    const target = view.controls.at(-1)!;
    recognizePagination(view, () => undefined);
    expect(target.pager).toBeUndefined();
    recognizePagination(view, () => ({ page: 3, disabled: false }));
    expect(target.pager).toBeUndefined();
    recognizePagination(view, () => ({ page: 4, disabled: true }));
    expect(target).toMatchObject({ disabled: true, pager: { page: 4 } });
  });

  it('rejects incomplete, ambiguous, unrelated and conflicting evidence', () => {
    for (const labels of [
      ['Previous', 'Next'], ['1', '3', '4', 'Next'], ['Previous', '2', '4', 'Next'],
      ['Previous', '1', '2', '8', 'Next'], ['Previous', '3', '4', '4', 'Next'],
      ['Previous', '4', '3', 'Next'], ['Previous', '3', '4', 'Save', 'Next'], [...strip, ...strip],
    ]) expect(numberedNext(observation(labels))).toBeUndefined();
    for (const property of [{ role: 'textbox' }, { rowHint: 'record' }, { truncated: true }, { selected: true }]) {
      const view = observation(strip);
      Object.assign(view.controls[3]!, property);
      expect(numberedNext(view)).toBeUndefined();
    }
    const view = observation(strip);
    view.pagination = { page: 5 };
    expect(numberedNext(view)).toBeUndefined();
    delete view.pagination;
    view.url = 'https://test.invalid/?page=4&current=5';
    expect(numberedNext(view)).toBeUndefined();
  });
});
