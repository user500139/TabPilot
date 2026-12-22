import type { ToolResultMessage } from '@earendil-works/pi-ai';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';

export const SHORT_RESULT_TOKENS = 2_000;
const MAX_RESULT_TOKENS = 10_000;
const IMAGE_TOKENS = 1_200; // Same estimate as Pi compaction, independent of base64 length.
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
function excerpt(text: string, keep: number) {
  if (text.length <= keep) return text;
  const segments = graphemes.segment(text);
  const head = segments.containing(Math.ceil(keep / 2))!;
  const tail = segments.containing(text.length - Math.floor(keep / 2) - 1)!;
  return text.slice(0, head.index) + '…[已截断]…' + text.slice(tail.index + tail.segment.length);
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
    // Keep page.truncated reserved for the browser's own capture limits.
    root.resultTruncated = true;
    render = keep => renderResult(root, keep);
    if (tokenCount(render(0)) > budget)
      render = keep => JSON.stringify({ resultTruncated: true, excerpt: excerpt(text, keep) });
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

export function limitToolResult(message: ToolResultMessage, cache?: ResultCache): ToolResultMessage {
  const texts = message.content.flatMap((part, index) => {
    if (part.type !== 'text') return [];
    const entry = cache?.get(part.text) ?? { tokens: tokenCount(part.text) };
    cache?.set(part.text, entry);
    return [{ part, index, entry }];
  });
  let budget = MAX_RESULT_TOKENS - (message.content.length - texts.length) * IMAGE_TOKENS;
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
