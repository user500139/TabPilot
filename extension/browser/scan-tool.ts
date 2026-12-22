import type { Args, ToolFactory } from './tools';

export function scanTool(tool: ToolFactory) {
  return tool('dom_scan',
    'Collect public rows using verified Next Page controls and/or vertical scrolling. Check complete, coverage, issues and recovery. Resume with the same tab, cursor and query. A recovered batch keeps its batchId. Count it once. At next_page switch scroll to both with a verified pager, or click once separately and verify an adjacent page before resuming. For verify observe first, never repeat an unconfirmed click. Set waitForText to [].',
    {
      source: { type: 'integer', minimum: 0, description: '1-based index in tables (including lists), 0 for rows [label,value,url]' },
      scope: { type: 'string', enum: ['list', 'list_fixed', 'single_page', 'sample'],
        description: 'list enumerates all matches, automatically optimizing a verified page size on page one. list_fixed preserves the current size if required. single_page only for an explicit pagination slice. sample for a preview, bounded range or individual lookup. Keep unchanged on resume.' },
      mode: { type: 'string', enum: ['current', 'page', 'scroll', 'both'], description: 'Current window, pages, vertical scrolling, or scroll each page then paginate. For single_page use current or scroll.' },
      nextRef: { type: 'string', description: 'Current pager ref for page/both. Empty for other modes, resuming both with a bound offscreen pager, or recovering a lost batch with latest when the pager disappeared.' },
      scrollTarget: { type: 'string', description: 'verticalTarget or scrollAreas target for scroll/both, otherwise empty string' },
      keyColumn: { type: 'integer', minimum: 0, description: '1-based position of unique key in source columns. 0 if unknown, keep possible duplicates.' },
      columns: { type: 'array', items: { type: 'string' }, maxItems: 32, description: 'Exact names including numeric headers, or #2 for the second column (1-based). [] for all. For frequency queries select just the grouping columns.' },
      minOccurrences: { type: 'integer', minimum: 0, maximum: 10000, description: '0 returns individual filtered rows. N >= 1 returns each distinct tuple of output columns once when its filtered row count reaches N across batches and pages. For more than 2 use 3. Never use a group as the unique row key.' },
      filterColumn: { type: 'integer', minimum: 0, description: '1-based position to filter on. 0 disables filtering unless operator is resume.' },
      operator: { type: 'string', enum: ['contains', 'equals', 'not_equals', 'gt', 'gte', 'lt', 'lte', 'resume'], description: 'Comparison before grouping. Use contains for no filter. With cursor use resume for saved conditions. Leave columns and value empty, keyColumn, filterColumn and minOccurrences 0.' },
      value: { type: 'string', description: 'Filter operand, empty string for no filter' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum browser actions per batch (1–50), independent of row count. Also bounded by result size and time.' },
      cursor: { type: 'string', description: 'Empty for new scan, returned UUID for continuation, latest to recover after interruption' },
    });
}

export function checkScanArgs(args: Args) {
  const { mode, nextRef, scrollTarget, limit, cursor, minOccurrences } = args;
  const page = mode === 'page' || mode === 'both';
  const scroll = mode === 'scroll' || mode === 'both';
  const hiddenPager = nextRef === '' && ((mode === 'both' && cursor) || cursor === 'latest');
  if (args.operator === 'resume' && (!cursor || args.keyColumn || args.filterColumn || minOccurrences ||
      (args.columns as string[]).length || args.value))
    throw new Error('resume 需要 cursor。columns 使用 []，value 留空，keyColumn、filterColumn 和 minOccurrences 填 0。');
  if (page && args.scope === 'single_page')
    throw new Error('用户只要求一个分页时不能批量翻页，请用 scroll 或 current。');
  if (!Number.isSafeInteger(minOccurrences) || Number(minOccurrences) < 0 || Number(minOccurrences) > 10_000)
    throw new Error('minOccurrences 使用 0 至 10000 的整数，0 表示逐行返回。');
  if (![args.source, args.keyColumn, args.filterColumn].every(x => Number.isSafeInteger(x) && Number(x) >= 0) ||
      !Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 50 ||
      (page ? !hiddenPager && !/^r-[\da-z-]{8,80}$/i.test(String(nextRef)) : !!nextRef) ||
      (scroll ? !/^(document|s-[a-f0-9]{24})$/.test(String(scrollTarget)) : !!scrollTarget) ||
      (cursor && cursor !== 'latest' && !/^[a-f0-9-]{36}$/.test(String(cursor))) ||
      (args.waitForText as string[]).length)
    throw new Error('请核对扫描模式、序号、控件引用和滚动目标。limit 为 1–50，waitForText 使用 []。');
}
