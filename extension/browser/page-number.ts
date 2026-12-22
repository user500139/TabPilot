// A position is evidence only when all explicit page parameters agree.
// Offset, cursor and zero-based index parameters are not page numbers.
export function isPageParameter(key: string) {
  return /^(?:page(?:[-_]?(?:no|num|number))?|current(?:[-_]?page)?)$/i.test(key);
}

export function pageQueries(parsed: URL) {
  const query = parsed.hash.indexOf('?');
  const parameters = [parsed.searchParams];
  if (query >= 0) parameters.push(new URLSearchParams(parsed.hash.slice(query + 1)));
  return parameters;
}

// Only pair an already verified pager control with one explicit size field.
// "limit" and "size" often describe business data. Ambiguity between an SPA
// route and the main query is also a reason to keep both parameters intact.
export function pageSizeKey(url: string, value: number): string | undefined {
  const parsed = URL.parse(url);
  if (!parsed || !Number.isSafeInteger(value) || value < 1) return;
  let matched: string | undefined;
  for (const params of pageQueries(parsed)) {
    for (const [key, raw] of params) {
      if (!/^(?:page[-_]?size|(?:rows[-_]?)?per[-_]?page)$/i.test(key)) continue;
      if (matched || raw !== String(value)) return;
      matched = key;
    }
  }
  return matched;
}

export function pageNumber(url: string): number | undefined {
  const parsed = URL.parse(url);
  if (!parsed) return;
  let page: number | undefined;
  for (const params of pageQueries(parsed)) {
    for (const [key, value] of params) {
      if (!isPageParameter(key)) continue;
      const n = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1 || (page !== undefined && page !== n)) return;
      page = n;
    }
  }
  return page;
}
