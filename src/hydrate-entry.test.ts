import { expect, it } from 'vitest';
import { analyze, buildReport } from './core.js';
import { analyze as analyzeInternal } from './analyze.js';
import { hydrateEntry } from './hydrate-entry.js';
import { PREVIEW_CHARS } from './types.js';

const row = (side: 'request' | 'response', text: string) => ({
  request: {
    method: 'POST',
    url: 'https://example.test/preview',
    headers: [],
    postData: { mimeType: 'text/plain', text: side === 'request' ? text : 'same' },
  },
  response: {
    status: 200,
    headers: [],
    content: { mimeType: 'text/plain', text: side === 'response' ? text : 'same' },
  },
});
class MutableCapture extends Blob {
  original: string;
  changed = false;
  from = 'ACCEPTED';
  to = 'REJECTED';
  constructor(side: 'request' | 'response', text: string) {
    const original = JSON.stringify({ log: { entries: [row(side, text)] } });
    super([original]);
    this.original = original;
  }
  override slice(start?: number, end?: number, type?: string) {
    return this.changed
      ? new Blob([this.original.slice(start, end).replace(this.from, this.to)])
      : super.slice(start, end, type);
  }
}
const options = { limits: { bodyBytes: 16, totalBodyBytes: 0 } };

it.each(['request', 'response'] as const)(
  'verifies deferred %s previews for entry reads and reports',
  async (side) => {
    const text = 'ACCEPTED' + 'x'.repeat(56);
    const source = new MutableCapture(side, text);
    const analysis = await analyzeInternal(source, options);
    const read = () => hydrateEntry(analysis, analysis.entries[0]);
    const eager = await analyze(source, options);
    const first = await read();
    const body = side === 'request' ? first.requestBody : first.body;
    expect(body).toMatchObject({ state: 'limited', preview: text, previewDeferred: false });
    const report = await buildReport(eager);
    expect(report.contexts[0].partitions[0].sample?.[side].body).toMatchObject({
      state: 'limited',
      text,
      truncated: true,
    });
    source.changed = true;
    await expect(read()).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await expect(buildReport(eager)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    source.changed = false;
    expect((await read()).id).toBe(0);
  },
);

it('verifies only the bounded Unicode-safe display prefix of a parser-limited body', async () => {
  const prefix = 'a'.repeat(PREVIEW_CHARS - 1);
  const source = new MutableCapture('response', prefix + '🙂ACCEPTED' + 'x'.repeat(100000));
  const analysis = await analyzeInternal(source, options);
  const read = () => hydrateEntry(analysis, analysis.entries[0]);
  expect((await read()).body.preview).toBe(prefix);
  source.changed = true; // This suffix is beyond the displayed prefix.
  expect((await read()).body).toMatchObject({ state: 'limited', preview: prefix });
  source.from = 'aaaa';
  source.to = 'baaa';
  await expect(read()).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
});

it('distinguishes invalid Unicode code units from replacement characters in limited previews', async () => {
  const source = new MutableCapture('response', 'left\ud800right' + 'x'.repeat(64));
  source.from = '\\ud800';
  source.to = '\\ufffd';
  const analysis = await analyzeInternal(source, options);
  const read = () => hydrateEntry(analysis, analysis.entries[0]);
  expect((await read()).body.preview).toContain('\ud800');
  source.changed = true;
  await expect(read()).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
});

it('keeps identical limited previews out of complete-body grouping evidence', async () => {
  const entry = row('response', 'ACCEPTED' + 'x'.repeat(56));
  const result = await analyzeInternal(
    new Blob([JSON.stringify({ log: { entries: [entry, entry] } })]),
    options,
  );
  expect(result.outcomes.map((g) => g.members)).toEqual([[0], [1]]);
  expect(result.entries.every((e) => e.body.state === 'limited' && e.body.hash === undefined)).toBe(
    true,
  );
});

it('rereads verified evidence after import exhausts the shared shape budget', async () => {
  const first = row('response', '{"first":1}');
  first.response.content.mimeType = 'application/json';
  const second = {
    ...row('request', 'original request'),
    response: { status: 200, headers: [], content: { text: '{"second":2}' } },
  };
  const file = new Blob([JSON.stringify({ log: { entries: [first, second] } })]);
  const limits = { totalShapeNodes: 2, totalBodyBytes: 0 };
  const internal = await analyzeInternal(file, { limits });
  const retained = internal.entries[1];
  expect(retained.body.state).toBe('binary');
  expect(retained.requestBody.evicted).toBe(true);
  const reread = await hydrateEntry(internal, retained);
  expect(reread.requestBody.text).toBe('original request');
  expect(reread.body.state).toBe('binary');
  expect(reread.body.text).toBeUndefined();

  const report = await buildReport(await analyze(file, { limits }));
  const sample = report.contexts
    .flatMap((context) => context.partitions)
    .find((partition) => partition.sample?.entry === 1)?.sample;
  expect(sample?.request.body.text).toBe('original request');
  expect(sample?.response.body.state).toBe('binary');
  expect(sample?.response.body.text).toBeUndefined();
});
