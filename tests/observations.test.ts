import { expect, it } from 'vitest';
import { Observations } from '../extension/agent/observations';

it('recalls numbered observations without recovering executable handles', () => {
  const pages = new Observations();
  const page = { title: '详情', url: 'https://example.org/', text: 'SSO 配置', controls: [
    { label: '详情', href: 'https://example.org/detail', ref: 'r-0123456789', value: 'secret' },
  ] } as any;
  expect(pages.observe(page)).toBe(1);
  expect(pages.observe(page)).toBe(1);
  expect(pages.observe({...page,text:'下一页'})).toBe(2);
  expect(JSON.stringify(pages.read(1))).not.toMatch(/r-0123456789|secret/);
  expect(pages.read(1).text).toBe('SSO 配置');
  expect(()=>pages.read(0)).toThrow();
});
