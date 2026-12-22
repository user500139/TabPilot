import type { ToolResultMessage } from '@earendil-works/pi-ai';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';

export const SHORT_RESULT_TOKENS = 2_000;
const MAX_RESULT_TOKENS = 10_000;
export const IMAGE_TOKENS = 1_200; // Same estimate as Pi compaction, independent of base64 length.
const ordinaryText = { disallowedSpecial: new Set<string>() };
const graphemes = new Intl.Segmenter();

export function tokenCount(text: string): number {
  return countTokens(text, ordinaryText);
}

export function resultTokens(message: ToolResultMessage): number {
  return message.content.reduce((total, part) =>
    total + (part.type === 'image' ? IMAGE_TOKENS : tokenCount(part.text)), 0);
}

// A token can end inside a UTF-8 character. Cut the original string on
// grapheme boundaries, including when the page contains emoji or combining marks.
function gap(text: string, keep: number) {
  const segments = graphemes.segment(text);
  const head = segments.containing(Math.ceil(keep / 2))!;
  const tail = segments.containing(text.length - Math.floor(keep / 2) - 1)!;
  return { offset: head.index, end: tail.index + tail.segment.length };
}

function excerpt(text: string, keep: number) {
  if (text.length <= keep) return text;
  const { offset, end } = gap(text, keep);
  return text.slice(0, offset) + '…[已截断]…' + text.slice(end);
}

type Range = { section: string; offset: number; end: number; total: number };

// Report half-open ranges in the original capture. Array positions are
// distinct from business row numbers and the DOM's 1-based table indexes.
function missingRanges(source: Record<string, unknown>, keep: number, previous?: Range[]) {
  const ranges: Range[] = [];
  function list(section: string, items: unknown) {
    if (!Array.isArray(items)) return;
    // A second reduction keeps a shorter prefix/suffix of the same source.
    // Use the original total, not the position in the already shortened array.
    const prior = previous?.find(range => range.section === section);
    if (items.length <= keep) {
      if (prior) ranges.push(prior);
      return;
    }
    const total = prior?.total ?? items.length;
    ranges.push({ section, offset: Math.ceil(keep / 2), end: total - Math.floor(keep / 2), total });
  }
  list('controls', source.controls);
  list('rows', source.rows);
  const { tables, text } = source;
  if (!previous && Array.isArray(tables)) {
    for (let i = 0; i < tables.length; i++) {
      const rows = tables[i]?.rows;
      const section = 'tables[' + i + '].rows';
      if (Array.isArray(rows) && i >= Math.ceil(keep / 2) && i < tables.length - Math.floor(keep / 2))
        ranges.push({ section, offset: 0, end: rows.length, total: rows.length });
      else list(section, rows);
    }
  }
  if (!previous && typeof text === 'string' && text.length > Math.max(64, keep))
    ranges.push({ section: 'text', ...gap(text, Math.max(64, keep)), total: text.length });
  return ranges;
}

// Keep complete records from both ends, including selected options. The same
// rules apply to page, read_observation's data and read_operations' historicalPage.
function renderResult(result: object, keep: number) {
  return JSON.stringify(result, (key, value) => {
    if (Array.isArray(value) && !['scrollAreas', 'columns', 'columnIndexes', 'cells'].includes(key) &&
        value.length > keep) {
      const head = Math.ceil(keep / 2), tail = value.length - Math.floor(keep / 2);
      if (key === 'options') return value.filter((item, i) => i < head || i >= tail || item?.selected);
      return [...value.slice(0, head), ...value.slice(tail)];
    }
    if (typeof value !== 'string') return value;
    // Never turn a long link or handle into a different executable string.
    if (/^(url|href|origin|ref|target|snapshot|.*Id)$/.test(key))
      return value.length <= Math.max(2048, keep) ? value : undefined;
    return excerpt(value, Math.max(64, keep));
  });
}

function limitedText(text: string, budget: number) {
  if (budget < 16) return budget > 0 ? '…' : '';
  let result;
  try {
    result = JSON.parse(text);
  } catch {
    // Plain tool errors and status messages are valid too.
  }
  let render = (keep: number) => excerpt(text, keep);
  if (result && typeof result === 'object') {
    const root = Array.isArray(result) ? { data: result } : result;
    const source = root.page ?? root.data?.historicalPage ?? root.data?.historicalData ?? root.data;
    const observationId = root.sourceObservationId ?? root.data?.observationId;
    const step = root.step ?? root.data?.action?.step ?? root.data?.step;
    const recovery = root.recovery ?? (source && typeof source === 'object' &&
      (observationId || step || root.data?.section && root.data?.messageId) ? {
      read: 'read_result_range',
      observationId: observationId ?? 0,
      messageId: root.data?.messageId ?? '',
      step: step ?? 0,
    } : undefined);
    const clipped = root.resultTruncated;
    const previous = clipped ? (Array.isArray(root.ranges) ? root.ranges : []) : undefined;
    if (clipped) {
      delete root.recovery;
      delete root.ranges;
    }
    // Keep page.truncated reserved for the browser's own capture limits.
    root.resultTruncated = true;
    render = keep => {
      const body = renderResult(root, keep);
      if (!source || typeof source !== 'object') return body;
      const ranges = missingRanges(source, keep, previous);
      if (!recovery && !ranges?.length) return body;
      return body.slice(0, -1) + ',' + JSON.stringify({ recovery, ranges }).slice(1);
    };
    if (tokenCount(render(0)) > budget) {
      const ranges = recovery && source ? missingRanges(source, 0, previous) : undefined;
      render = keep => JSON.stringify({ resultTruncated: true, recovery, ranges, excerpt: excerpt(text, keep) });
      if (tokenCount(render(0)) > budget)
        render = keep => JSON.stringify({ resultTruncated: true, recovery, excerpt: excerpt(text, keep) });
    }
  }
  // Measure the final serialization, including escapes and the truncation marker.
  let low = 0, high = text.length;
  let best = render(0);
  if (tokenCount(best) > budget) return '…';
  // Probe small array sizes first. A dense collection can be megabytes long
  // but only a few dozen of its records may fit.
  const first = result && typeof result === 'object' ? 128 : budget * 2;
  while (low + 1 < high) {
    const keep = Math.min(low ? low * 4 : first, Math.floor((low + high) / 2));
    const next = render(keep);
    if (tokenCount(next) <= budget) {
      best = next;
      low = keep;
    } else high = keep;
  }
  return best;
}

// Pi can clone messages between model calls. Cache by the actual text within
// one prompt only, never by call ID (which different turns can reuse).
export type ResultCache = Map<string, { tokens: number; clipped?: { budget: number; text: string } }>;

const fieldTools = new Set(['dom_fill', 'dom_fill_batch', 'dom_select', 'dom_select_options', 'dom_selection', 'cdp_type']);

// Transform a copy only at the model boundary. History, URL provenance and
// partial-result recovery continue to use the original Pi receipt.
function modelReceipt(message: ToolResultMessage, rawScreenshots: boolean): ToolResultMessage {
  const { toolName, content, isError } = message;
  const image = !rawScreenshots && content.some(part => part.type === 'image');
  if (!image && (isError || (!fieldTools.has(toolName) && toolName !== 'update_plan' && toolName !== 'record_result_list')))
    return message;
  const first = content[0];
  let result;
  if (first?.type === 'text') {
    try { result = JSON.parse(first.text); } catch { /* Legacy plain text does not identify a masked image. */ }
  }
  const data = result?.data;
  const modes = [data?.screenshotMode, data?.action?.screenshotMode].filter(mode => mode !== undefined);
  // A replay can acquire the current turn's details. For actual browser
  // screenshots only a mask recorded at capture time can prove it was applied.
  const hidden = image && (modes.length ? modes.some(mode => mode !== 'masked')
    : toolName.startsWith('cdp_') ||
      (message.details as { rawScreenshot?: boolean } | undefined)?.rawScreenshot !== false);
  let changed = false;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    if (hidden) {
      result.imageOmitted = '当前仅允许已遮蔽截图';
      changed = true;
    }
    if (!isError && !result.error) {
      const batch = toolName === 'dom_fill_batch';
      const verifiedFields = batch ? Array.isArray(data?.action?.fields) && data.action.fields.length >= 2 &&
        data.action.fields.every((f: { verified?: boolean }) => f?.verified === true) : data?.observation?.field;
      if (fieldTools.has(toolName) && result.page && data?.fieldOnly && data.action?.verified === true &&
          verifiedFields && data.observation?.status === 'observed' && data.observationId && !result.actionId) {
        delete result.page;
        result.pageOmitted = true;
        delete data.fieldOnly;
        if (!batch && data.action.dispatched === data.dispatched) delete data.action.dispatched;
        if (!result.progress || !result.progress.warning && !result.progress.blocked &&
            ['progress', 'changed', 'unchanged'].includes(result.progress.outcome)) {
          delete result.summary;
          delete result.progress;
        }
        const { field, evidence } = data.observation;
        if (batch) {
          // No wait targets and no changes outside the fields. Added lines
          // would just repeat user-provided values.
          delete data.observation.evidence;
        } else if (field.valueMatchesRequest || toolName === 'dom_selection') {
          if (Array.isArray(evidence)) data.observation.evidence = evidence.filter(value => value !== field.value);
          delete field.value;
        }
        changed = true;
      } else if (toolName === 'update_plan' && Array.isArray(data?.steps)) {
        result.success = true;
        result.remaining = data.steps.length;
        delete result.summary;
        delete result.data;
        changed = true;
      } else if (toolName === 'record_result_list' && Array.isArray(data)) {
        result.success = true;
        result.count = data.length;
        delete result.summary;
        delete result.data;
        changed = true;
      }
    }
  }
  if (!changed && !hidden) return message;
  const projected = content.filter(part => !hidden || part.type !== 'image');
  if (changed && first?.type === 'text') projected[0] = { ...first, text: JSON.stringify(result) };
  else if (hidden) projected.push({ type: 'text', text: '当前仅允许已遮蔽截图，已省略历史图像。' });
  return { ...message, content: projected };
}

export function limitToolResult(
  input: ToolResultMessage, cache?: ResultCache, rawScreenshots = false, maxTokens = MAX_RESULT_TOKENS,
): ToolResultMessage {
  const message = modelReceipt(input, rawScreenshots);
  const texts = message.content.flatMap((part, index) => {
    if (part.type !== 'text') return [];
    const entry = cache?.get(part.text) ?? { tokens: tokenCount(part.text) };
    cache?.set(part.text, entry);
    return [{ part, index, entry }];
  });
  let budget = maxTokens - (message.content.length - texts.length) * IMAGE_TOKENS;
  if (texts.reduce((sum, item) => sum + item.entry.tokens, 0) <= budget) return message;
  // Native receipts have one text block. For multipart results, preserve
  // short blocks first and share the remaining budget between long blocks.
  const content = [...message.content];
  texts.sort((a, b) => a.entry.tokens - b.entry.tokens);
  for (const [i, { part, index, entry }] of texts.entries()) {
    const allowance = Math.floor(budget / (texts.length - i));
    if (entry.tokens > allowance) {
      if (entry.clipped?.budget !== allowance)
        entry.clipped = { budget: allowance, text: limitedText(part.text, allowance) };
      content[index] = { ...part, text: entry.clipped.text };
    }
    budget -= Math.min(allowance, entry.tokens);
  }
  return { ...message, content };
}
