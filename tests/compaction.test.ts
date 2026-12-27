import { expect, test } from 'bun:test';
import type { ExtensionContext, SessionBeforeCompactEvent } from '@earendil-works/pi-coding-agent';
import { createHandler } from '../src/index.ts';

type Request = Parameters<ExtensionContext['modelRegistry']['streamSimple']>;
const completed = (text = 'Use SQLite.', stopReason = 'stop') => ({
  stopReason, content: [{ type: 'text', text }],
  usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
    cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 } },
});
function fixture(...responses: unknown[]) {
  const requests: Request[] = [];
  const notices: string[] = [];
  const controller = new AbortController();
  const event: SessionBeforeCompactEvent = {
    type: 'session_before_compact', signal: controller.signal, reason: 'threshold', willRetry: false,
    branchEntries: [], customInstructions: 'Include storage.', preparation: {
      tokensBefore: 50000, firstKeptEntryId: 'keep', previousSummary: 'Discuss storage.',
      messagesToSummarize: [{ role: 'user', content: [{ type: 'text', text: 'Try SQLite.' },
        { type: 'image', data: 'PRIVATE_IMAGE', mimeType: 'image/png' }], timestamp: 1 }],
      isSplitTurn: true, turnPrefixMessages: [
        { role: 'user', content: 'Keep SQLite.', timestamp: 2 },
        { role: 'toolResult', toolCallId: 'id', toolName: 'write', content: [{ type: 'text', text: 'No space.' }], isError: true, timestamp: 3 },
      ], fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
    },
  };
  const ctx = {
    model: { reasoning: true, maxTokens: 8192 }, sessionManager: { getSessionId: () => 'A' },
    ui: { notify: (text: string) => notices.push(text) },
    modelRegistry: { streamSimple(...args: Request) {
      requests.push(args);
      const response = responses.shift();
      return { result: async () => { if (response instanceof Error) throw response; return response; } };
    } },
  } as unknown as ExtensionContext;
  return { requests, notices, event, ctx, controller };
}

test('keeps Pi boundary, merges split span, marks errors, excludes image data and respects manual focus', async () => {
  const f = fixture(completed());
  const out = await createHandler()({ ...f.event, reason: 'manual' }, f.ctx);
  expect(out.compaction).toMatchObject({ summary: 'Use SQLite.', firstKeptEntryId: 'keep', tokensBefore: 50000 });
  expect(f.requests).toHaveLength(1);
  const [, context, opts] = f.requests[0];
  expect(context.systemPrompt).toContain('Include storage.');
  for (const s of ['Discuss storage.', 'Try SQLite.', 'Keep SQLite.', 'write: FAILED', 'No space.']) expect(context.messages[0].content).toContain(s);
  expect(context.messages[0].content).not.toContain('PRIVATE_IMAGE');
  expect(opts).toMatchObject({ reasoning: 'low', maxTokens: 3072, cacheRetention: 'none' });
});
for (const [reason, text] of [['length', 'partial'], ['stop', '  '], ['stop', 'x'.repeat(6001)]]) {
  test(`retries invalid ${reason} (${text.length} chars) once and records both costs`, async () => {
    const f = fixture(completed(text, reason), completed());
    const out = await createHandler()(f.event, f.ctx);
    expect(out.compaction?.summary).toBe('Use SQLite.');
    expect(out.compaction?.usage?.totalTokens).toBe(30);
    expect(out.compaction?.usage?.cost.total).toBe(4);
    expect(f.requests[1][2]?.maxTokens).toBe(2048);
    expect(f.requests[1][1].systemPrompt).toContain('Very short');
  });
}
test('cooldown after two failures; manual override and reset', async () => {
  const f = fixture(completed('', 'length'), completed('', 'length'), completed(), completed());
  const run = createHandler();
  expect(await run(f.event, f.ctx)).toEqual({ cancel: true });
  expect(await run(f.event, f.ctx)).toEqual({ cancel: true });
  expect(f.requests).toHaveLength(2);
  expect(f.notices).toHaveLength(1);
  expect((await run({ ...f.event, reason: 'manual' }, f.ctx)).compaction).toBeDefined();
  expect((await run(f.event, f.ctx)).compaction).toBeDefined();
});
for (const reason of ['aborted', 'error', 'toolUse']) {
  test(`never persists ${reason} as a checkpoint`, async () => {
    const f = fixture(completed('partial', reason));
    expect(await createHandler()(f.event, f.ctx)).toEqual({ cancel: true });
    expect(f.requests).toHaveLength(1);
  });
}
test('failure cannot leak provider messages or block another session', async () => {
  const f = fixture(new Error('PRIVATE'), completed());
  const run = createHandler();
  expect(await run(f.event, f.ctx)).toEqual({ cancel: true });
  expect(f.notices.join('')).not.toContain('PRIVATE');
  f.ctx.sessionManager.getSessionId = () => 'B';
  expect((await run(f.event, f.ctx)).compaction).toBeDefined();
});
test('cancel pending request without cooldown', async () => {
  const f = fixture(new Promise(() => {}), completed());
  const run = createHandler();
  const pending = run(f.event, f.ctx);
  f.controller.abort();
  expect(await pending).toEqual({ cancel: true });
  expect(f.requests[0][2]?.signal?.aborted).toBeTrue();
  expect(f.notices).toHaveLength(0);
  expect((await run({ ...f.event, signal: new AbortController().signal }, f.ctx)).compaction).toBeDefined();
});
test('timeout even when the provider ignores the abort signal', async () => {
  const f = fixture(new Promise(() => {}));
  expect(await createHandler(20)(f.event, f.ctx)).toEqual({ cancel: true });
  expect(f.notices[0]).toContain('timed out');
});
test('respects smaller provider cap, non-reasoning and overflow path', async () => {
  const f = fixture(completed());
  Object.assign(f.ctx.model!, { maxTokens: 512, reasoning: false });
  await createHandler()({ ...f.event, reason: 'overflow' }, f.ctx);
  expect(f.requests[0][2]?.maxTokens).toBe(512);
  expect(f.requests[0][2]?.reasoning).toBeUndefined();
});
