import { expect, it } from 'vitest';
import { pageNumber } from '../extension/browser/page-number';

it('reads one unambiguous positive page number from ordinary and hash routes', () => {
  const route = (query: string) => pageNumber('https://example.org/list' + query);
  expect(route('?current=2&pageSize=100')).toBe(2);
  expect(route('?page=3#/list?page_no=3')).toBe(3);
  expect(route('#/list?currentPage=4')).toBe(4);
  for (const query of ['?current=1&page=2', '?page=1&page=3', '?page=4#/list?pageNum=3',
    '?p=5&offset=4&pageIndex=3&pageSize=5', '?page=0', '?page=2.1', '?page=9007199254740992']) {
    expect(route(query)).toBeUndefined();
  }
});
