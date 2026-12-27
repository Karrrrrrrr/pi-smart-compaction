import { randomUUID } from 'node:crypto';
import type { CompactionResult, ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent, SessionBeforeCompactResult } from '@earendil-works/pi-coding-agent';
import { instructions, transcript } from './prompt.ts';

type Usage = NonNullable<CompactionResult['usage']>;
function accumulate(a: Usage | undefined, b: Usage): Usage {
  if (!a) return b;
  const total = structuredClone(a);
  for (const key of ['input', 'output', 'totalTokens', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'reasoning', 'imageOutput'] as const) {
    if (b[key] !== undefined) total[key] = (a[key] ?? 0) + b[key];
  }
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const) total.cost[key] += b.cost[key];
  total.cost.totalFromProvider = !!a.cost.totalFromProvider && !!b.cost.totalFromProvider;
  return total;
}

export function createHandler(timeoutMs = 90_000) {
  let blocked: { session: string; until: number } | undefined;
  return async (event: SessionBeforeCompactEvent, ctx: ExtensionContext): Promise<SessionBeforeCompactResult> => {
    const { signal, preparation: p, reason } = event;
    const model = ctx.model;
    const session = ctx.sessionManager.getSessionId();
    if (signal.aborted || (reason !== 'manual' && blocked?.session === session && Date.now() < blocked.until)) {
      return { cancel: true };
    }
    function fail(reason: string): SessionBeforeCompactResult {
      if (!signal.aborted) {
        blocked = { session, until: Date.now() + 300_000 };
        ctx.ui.notify(`Smart compaction: ${reason}. No summary saved. Automatic attempts paused for 5 minutes; /compact can retry.`, 'warning');
      }
      return { cancel: true };
    }
    try {
      if (!model) return fail('no active model');
      const text = transcript(p);
      if (!text) return fail('no text to summarize');
      let usage: Usage | undefined;
      for (const retry of [false, true]) {
        const deadline = AbortSignal.timeout(timeoutMs);
        const combined = AbortSignal.any([signal, deadline]);
        const output = ctx.modelRegistry.streamSimple(model, {
          systemPrompt: instructions(retry, event.customInstructions),
          messages: [{ role: 'user', content: text, timestamp: Date.now() }],
        }, {
          maxTokens: Math.min(model.maxTokens, retry ? 2048 : 3072),
          reasoning: model.reasoning ? 'low' : undefined,
          signal: combined, timeoutMs, maxRetries: 0, cacheRetention: 'none', sessionId: randomUUID(),
        });
        // Also bound the wait for providers that ignore cancellation.
        let rejectWait!: () => void;
        const cancelled = new Promise<never>((_, reject) => { rejectWait = () => reject(combined.reason); });
        combined.addEventListener('abort', rejectWait, { once: true });
        const result = await Promise.race([output.result(), cancelled]).finally(() => combined.removeEventListener('abort', rejectWait));
        combined.throwIfAborted();
        usage = accumulate(usage, result.usage);
        const summary = result.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
        if (result.stopReason === 'length' || (result.stopReason === 'stop' && (!summary || summary.length > 6000))) continue;
        if (result.stopReason !== 'stop' || result.content.some(b => b.type === 'toolCall')) return fail('model did not finish normally');
        blocked = undefined;
        return { compaction: {
          summary, firstKeptEntryId: p.firstKeptEntryId, tokensBefore: p.tokensBefore, usage,
          details: { strategy: 'smart-compaction-v1', attempts: retry ? 2 : 1 },
        } };
      }
      return fail('empty, oversized or incomplete summary after retry');
    } catch (error) {
      return fail(error instanceof Error && error.name === 'TimeoutError' ? 'request timed out' : 'summary request failed');
    }
  };
}

export default function smartCompaction(pi: ExtensionAPI) {
  pi.on('session_before_compact', createHandler());
}
