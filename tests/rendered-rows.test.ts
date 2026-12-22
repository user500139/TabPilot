import { describe, expect, it } from 'vitest';
import { scanList } from '../extension/agent/list-scan';

const args = {
  source: 1, scope: 'single_page', mode: 'scroll', scrollTarget: 'document', nextRef: '', limit: 20,
  minOccurrences: 0, filterColumn: 0, operator: 'contains', value: '', columns: [], keyColumn: 0, waitForText: [],
};

function windows() {
  return [3, 52, 100, 150, 198].map((start, step) => ({
    origin: 'https://test.invalid', url: 'https://test.invalid/list?current=2', controls: [],
    scrollAreas: [{ target: 'document', label: 'Page', top: step * 75, max: 300, rect: { h: 100 } }],
    tables: [{
      columns: ['Code'], verticalTarget: 'document', truncated: false,
      rows: Array.from({ length: Math.min(55, 215 - start) }, (_, n) => ({
        index: start + n, cells: [String(start + n).padEnd(64, 'a')],
      })),
      coverage: { scope: 'window', indexed: false, headers: 1, renderedRows: 212,
        domRange: { first: 3, last: 214, revision: 'original' } },
    }],
  }));
}

async function scan(pages: ReturnType<typeof windows>) {
  let n = 0, saved = {};
  const storage = {
    get: async () => structuredClone(saved),
    set: async value => { saved = structuredClone(value); },
    remove: async () => { saved = {}; },
  };
  const browser = {
    target: { tabId: 8 },
    read: async () => pages[n],
    prepare: async () => ({}),
    execute: async () => ({ result: {}, after: { observation: pages[++n] } }),
  };
  let cursor = '';
  const indices: number[] = [];
  for (let i = 0; i < 8; i++) {
    const { data } = await scanList(browser, pages[n], { ...args, cursor }, 'rows', () => {}, storage);
    indices.push(...data.rows.map(row => row.index));
    if (!data.cursor) return { data, indices, batches: i + 1 };
    cursor = data.cursor;
  }
  throw Error('did not finish');
}

describe('rendered HTML table coverage', () => {
  it('verifies the native range across overlapping views and result limits without an ARIA total', async () => {
    const { data, indices, batches } = await scan(windows());
    expect(batches).toBeGreaterThan(1);
    expect(data).toMatchObject({ complete: true, reason: 'scroll_end', issues: [],
      coverage: { firstPage: 2, lastPage: 2, scanned: 212, throughRow: 214 } });
    expect(data.coverage.declaredRows).toBeUndefined();
    expect(indices).toEqual(Array.from({ length: 212 }, (_, i) => i + 3));
  });

  it.each([
    ['head gap', w => w[0].tables[0].rows.shift(), 'row_gap'],
    ['middle gap', w => w[2].tables[0].rows.splice(20, 1), 'row_gap'],
    ['missing tail', w => w.at(-1).tables[0].rows.pop(), 'unverified_window'],
    ['row recycling', w => { w[1].tables[0].coverage.domRange.revision = 'changed'; }, 'unverified_window'],
    ['lost evidence', w => { delete w[0].tables[0].coverage.domRange; }, 'unverified_window'],
  ])('does not certify a table with %s', async (_, change, issue) => {
    const pages = windows();
    change(pages);
    const { data } = await scan(pages);
    expect(data.complete).toBe(false);
    expect(data.issues).toContain(issue);
  });
});
