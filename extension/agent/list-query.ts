import type { Args } from '../browser/tools';

// Explicit positions are unambiguous even if the headers are numbers.
// Keep old position strings only when no such header exists.
export function columnPositions(names: string[], fields: string[]) {
  if (!fields.length) return names.map((_, i) => i);
  return fields.map(field => {
    if (/^#\d+$/.test(field)) return Number(field.slice(1)) - 1;
    const index = names.indexOf(field);
    if (index === -1 && /^\d+$/.test(field)) return Number(field) - 1;
    return index !== names.lastIndexOf(field) ? -1 : index;
  });
}

export function query(args: Args, columns: number[]) {
  const { source, scope, filterColumn, operator, value, minOccurrences } = args;
  return {
    source, scope, filter: filterColumn ? [filterColumn, operator, value] : null,
    grouping: minOccurrences ? [minOccurrences, columns] : null,
  };
}

// Persist positions and flags only. A literal supplied by the user is
// scoped to the current conversation, tab, origin and query in memory.
// After a worker restart or eviction explicit conditions still work.
const literals = new Map<string, string>();

export function rememberQuery(args: Args, names: string[], scope: string) {
  const filtered = !!args.filterColumn;
  const hasValue = filtered && !!args.value;
  if (hasValue) {
    literals.set(scope, String(args.value));
    if (literals.size > 32) literals.delete(literals.keys().next().value!);
  }
  return {
    columns: columnPositions(names, args.columns as string[]),
    keyColumn: Number(args.keyColumn), minOccurrences: Number(args.minOccurrences),
    filterColumn: Number(args.filterColumn), operator: filtered ? String(args.operator) : 'contains', hasValue,
  };
}

export type SavedQuery = ReturnType<typeof rememberQuery>;

export function resumeQuery(args: Args, saved: SavedQuery | undefined, scope: string) {
  if (args.operator !== 'resume') return args;
  if (!saved || (saved.hasValue && !literals.has(scope)))
    throw new Error('原筛选条件已不在内存中。保留 cursor，重新传入原列、分组和筛选条件。');
  const { columns, hasValue, ...criteria } = saved;
  return { ...args, ...criteria, columns: columns.map(i => '#' + (i + 1)), value: hasValue ? literals.get(scope) : '' };
}

export function forgetQuery(scope: string) {
  literals.delete(scope);
}
