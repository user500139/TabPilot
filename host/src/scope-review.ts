import type { TurnEndEvent, TurnEndEventResult } from '@earendil-works/pi-coding-agent';

export type ScopeHint = { tool: string; hint: string };

// A browser receipt offers one check, never an action. Only the extension's
// separate metadata can offer a hint. Model-visible tool text is untrusted.
export class ScopeReview {
  private state?: { phase: 'offered' | 'scheduled' | 'sent'; hint: string };

  offer(review: ScopeHint | undefined, active: string[]) {
    this.clear();
    if (review && active.includes(review.tool) && typeof review.hint === 'string' &&
        review.hint.trim() && review.hint.length <= 4096)
      this.state = { phase: 'offered', hint: review.hint };
  }

  clear() {
    this.state = undefined;
  }

  reconsider(event: TurnEndEvent): TurnEndEventResult | undefined {
    if (this.state?.phase !== 'offered' || event.outcome !== 'completed' || event.continue ||
        event.context.pendingMessages.length || event.toolResults.length) return;
    const { message } = event;
    if (message.role !== 'assistant' || message.stopReason !== 'stop' ||
        message.content.some(part => part.type === 'toolCall') ||
        !message.content.some(part => part.type === 'text' && part.text.trim())) return;

    // Pi can continue only from a non-assistant context. Drop this candidate
    // from the projection, keeping the original audit entry and tool results.
    const previous = event.context.llmMessages.filter(m => m.role !== 'system').at(-2);
    if (!previous || previous.role === 'assistant') return;
    this.state.phase = 'scheduled';
    return {
      entries: [...event.entries, { type: 'context_edit', targetId: event.messageEntryId, replacement: null }],
      continue: true,
    };
  }

  takeGuidance() {
    if (this.state?.phase !== 'scheduled') return;
    this.state.phase = 'sent';
    return this.state.hint;
  }

  // Acknowledge exactly once, on the first tool passed back to Chrome.
  takeReviewed() {
    const sent = this.state?.phase === 'sent';
    this.clear();
    return sent;
  }
}
