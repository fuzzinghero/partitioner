import { expect, it } from 'vitest';
import { analyze, getEntry, groupPage, memberPage, reviewPage } from './core.js';

function exchange(text: string, ref: string, status = 200, policy = 'private') {
  return {
    request: {
      method: 'GET',
      url: 'https://example.test/result',
      headers: [{ name: 'X-Reference', value: ref }],
    },
    response: {
      status,
      headers: [{ name: 'Cache-Control', value: policy }],
      content: { mimeType: 'application/json', text },
    },
  };
}
const capture = (entries: unknown[]) => new Blob([JSON.stringify({ log: { entries } })]);

it('interleaves the default partition list across pages while preserving partition members', async () => {
  const entries = [
    exchange('{"state":"normal","value":9007199254740992}', 'ordinary-one'),
    exchange('{"value":9007199254740993,"state":"normal"}', 'ordinary-two'),
    exchange('{"state":"normal","value":9007199254740994}', 'ordinary-three'),
    exchange('{"state":"exception","value":4100}', 'unusual-one'),
    exchange('{"state":"exception","value":4101}', 'unusual-two'),
    exchange('{"state":"exception","value":4100}', 'unusual-repeat'),
    exchange('{"state":"normal","value":9007199254740995}', 'control', 429),
    exchange('{"state":"normal","value":9007199254740996}', 'cacheable', 200, 'public'),
  ];
  const result = await analyze(capture(entries));
  const groups = (page: number, status = '200') =>
    groupPage(result, 'outcomes', page, '', undefined, status, 3);
  const ids = (page: ReturnType<typeof groups>) => page.rows.map((row) => row.representative);
  expect(ids(groups(0))).toEqual([0, 3, 7]);
  expect(ids(groups(1))).toEqual([1, 4, 2]);
  expect(ids(groups(0, '429'))).toEqual([6]);
  expect(ids(groups(0))).toEqual([0, 3, 7]);
  const exception = groups(0).rows[1];
  expect(exception.count).toBe(2);
  const members = memberPage(result, exception.id, 'outcomes', 0, '', '');
  expect(members.rows.map((row) => row.id)).toEqual([3, 5]);
  expect(result.outcomes.map((group) => group.members)).toEqual([
    [0],
    [3, 5],
    [6],
    [7],
    [1],
    [4],
    [2],
  ]);
  expect(result.outcomes.map((group) => group.number)).toEqual([1, 4, 6, 7, 2, 5, 3]);
  expect(result.entries[exception.representative].requestHeaders).toEqual(
    entries[3].request.headers,
  );
  expect(result.entries[exception.representative].body.text).toBe(entries[3].response.content.text);
});

it('separates literal JSON keys with or without retained bodies', async () => {
  const file = capture([
    exchange('{"left":10}', 'one'),
    exchange('{"left":20}', 'two'),
    exchange('{"right":100}', 'three'),
    exchange('{"right":200}', 'four'),
  ]);
  for (const totalBodyBytes of [1024, 0]) {
    const result = await analyze(file, { limits: { totalBodyBytes } });
    const review = groupPage(result, 'outcomes', 0, '', undefined, '', 10);
    expect(review.rows.map((row) => row.representative)).toEqual([0, 2, 1, 3]);
  }
});

it.each([
  ['detected JSON', 'text/plain', (kind: string, value: number) => JSON.stringify({ kind, value })],
  [
    'numeric strings',
    'application/json',
    (kind: string, value: number) => JSON.stringify({ kind, value: String(value) }),
  ],
  [
    'XML',
    'application/xml',
    (kind: string, value: number) => `<r kind="${kind}" amount="${value}"/>`,
  ],
  ['HTML', 'text/html', (kind: string, value: number) => `<p>${kind}</p><span>${value}</span>`],
  [
    'form fields',
    'application/x-www-form-urlencoded',
    (kind: string, value: number) => `kind=${kind}&amount=${value}`,
  ],
  [
    'multipart text fields',
    'multipart/form-data; boundary=review',
    (kind: string, value: number) =>
      `--review\r\nContent-Disposition: form-data; name="kind"\r\n\r\n${kind}\r\n--review\r\nContent-Disposition: form-data; name="amount"\r\n\r\n${value}\r\n--review--\r\n`,
  ],
])('interleaves %s without retaining body display text', async (_name, mime, render) => {
  const entries = ['ordinary', 'ordinary', 'exception', 'exception'].map((kind, index) => {
    const row = exchange(render(kind, index + 100), 'original-' + index);
    row.response.content.mimeType = mime;
    return row;
  });
  for (const totalBodyBytes of [4096, 0]) {
    const result = await analyze(capture(entries), { limits: { totalBodyBytes } });
    expect(result.outcomes.map((group) => group.members)).toEqual([[0], [2], [1], [3]]);
    expect(reviewPage(result).patterns.map((card) => card.partitionCount)).toEqual([2, 2]);
    if (!totalBodyBytes) expect(result.entries.every((entry) => entry.body.evicted)).toBe(true);
    const original = await getEntry(result, reviewPage(result).examples[1].representative);
    expect(original.requestHeaders).toEqual(entries[2].request.headers);
    expect(original.body.text).toBe(entries[2].response.content.text);
  }
});

it.each(['malformed XML', 'oversized JSON', 'numeric prose'])(
  'keeps %s literal for review',
  async (kind) => {
    const entries = ['ordinary', 'ordinary', 'exception', 'exception'].map((literal, i) => {
      const row = exchange(
        kind === 'malformed XML'
          ? `<r kind="${literal}" amount="${i}">`
          : kind === 'numeric prose'
            ? `<p>${literal}: reading ${i}</p>`
            : JSON.stringify({ literal, value: i, padding: 'x'.repeat(100) }),
        'original-' + i,
      );
      if (kind === 'malformed XML') row.response.content.mimeType = 'application/xml';
      if (kind === 'numeric prose') row.response.content.mimeType = 'text/html';
      return row;
    });
    const result = await analyze(capture(entries), {
      limits: kind === 'oversized JSON' ? { bodyBytes: 32 } : {},
    });
    expect(result.outcomes.map((group) => group.members)).toEqual([[0], [1], [2], [3]]);
    expect(reviewPage(result).totalPatterns).toBe(4);
  },
);

it('leaves a single numeric pattern in capture order', async () => {
  const result = await analyze(
    capture([1, 9, 3].map((value) => exchange(JSON.stringify({ value }), 'same'))),
  );
  expect(
    groupPage(result, 'outcomes', 0, '', undefined, '', 10).rows.map((row) => row.representative),
  ).toEqual([0, 1, 2]);
});

it('suggests 75 examples, reports compact pattern counts, and continues globally or within a pattern', async () => {
  const entries = Array.from({ length: 128 }, (_, i) =>
    exchange(
      JSON.stringify({ kind: i < 96 ? 'ordinary' : 'exception', value: 4100 + i }),
      `ref-${i}`,
    ),
  );
  entries.push(entries[0]);
  const result = await analyze(capture(entries));
  const first = reviewPage(result);
  expect(first).toMatchObject({
    total: 128,
    totalPatterns: 2,
    nextOffset: 75,
    patternsOutsidePage: 0,
  });
  expect(first.examples).toHaveLength(75);
  expect(first.examples.slice(0, 4).map((example) => example.representative)).toEqual([
    0, 96, 1, 97,
  ]);
  expect(first.patterns).toMatchObject([
    { id: 0, partitionCount: 96, requestCount: 97, nextOffset: 43 },
    { id: 1, partitionCount: 32, requestCount: 32, nextOffset: null },
  ]);
  const rest = reviewPage(result, { offset: 75 });
  expect([...first.examples, ...rest.examples].map((example) => example.partition)).toEqual(
    result.outcomes.map((group) => group.id),
  );
  expect(rest.nextOffset).toBeNull();

  const more = reviewPage(result, { pattern: 0, offset: 43, count: 2 });
  expect(more.examples.map((example) => example.representative)).toEqual([43, 44]);
  expect(more.nextOffset).toBe(45);
  const opened = await getEntry(result, more.examples[0].representative);
  expect(opened.requestHeaders).toEqual(entries[43].request.headers);
  expect(opened.body.text).toBe(entries[43].response.content.text);
  expect(
    memberPage(result, first.examples[0].partition, 'outcomes', 0, '', '').rows.map(
      (entry) => entry.id,
    ),
  ).toEqual([0, 128]);
});

it('reports patterns outside the suggestion and resolves evicted evidence for later inspection', async () => {
  const rows = Array.from({ length: 3 }, (_, i) =>
    exchange(`{"state":"state-${i}","value":${i}}`, `input-${i}`),
  );
  const result = await analyze(capture(rows), { limits: { totalBodyBytes: 0 } });
  const first = reviewPage(result, { count: 2 });
  expect(first).toMatchObject({
    total: 3,
    totalPatterns: 3,
    patternsOutsidePage: 1,
    nextOffset: 2,
  });
  expect(first.patterns).toHaveLength(2);
  const remaining = reviewPage(result, { offset: first.nextOffset! });
  const sample = await getEntry(result, remaining.examples[0].representative);
  expect(sample.body.text).toBe(rows[2].response.content.text);
  expect(sample.requestHeaders).toEqual(rows[2].request.headers);
  for (const options of [{ count: 0 }, { offset: -1 }, { pattern: 3 }])
    expect(() => reviewPage(result, options)).toThrow();
  await expect(getEntry(result, 3)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
});

it('provides a complete suggestion for a single partition or an empty capture', async () => {
  const file = capture(Array.from({ length: 4 }, () => exchange('{"state":"same"}', 'input')));
  const single = reviewPage(await analyze(file));
  expect(single).toMatchObject({
    examples: [{ pattern: 0, representative: 0 }],
    patterns: [{ partitionCount: 1, requestCount: 4, nextOffset: null }],
    total: 1,
    totalPatterns: 1,
    patternsOutsidePage: 0,
    nextOffset: null,
  });
  expect(reviewPage(await analyze(capture([])))).toEqual({
    examples: [],
    patterns: [],
    total: 0,
    totalPatterns: 0,
    patternsOutsidePage: 0,
    nextOffset: null,
  });
});
