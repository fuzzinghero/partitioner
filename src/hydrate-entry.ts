import { analyzeEntry } from './entry.js';
import { restoreBodyDisplay, sameBodyEvidence } from './body.js';
import { sourceFor } from './source.js';
import { streamEntries } from './stream.js';
import { HarError, throwIfAborted } from './errors.js';
import { PREVIEW_CHARS } from './types.js';
import type { Analysis, Entry } from './types.js';

/** Recover one bounded exchange without leaking native file-read failures. */
export async function hydrateEntry(
  analysis: Analysis,
  e: Entry,
  signal?: AbortSignal,
): Promise<Entry> {
  try {
    return await readEntry(analysis, e, signal);
  } catch (error) {
    if (error instanceof HarError) throw error;
    throw new HarError(
      'The local file changed or could not be reread consistently. Reimport the HAR.',
      'SOURCE_CHANGED',
    );
  }
}

/** Recover one bounded exchange without mutating retained capture evidence. */
async function readEntry(analysis: Analysis, e: Entry, signal?: AbortSignal): Promise<Entry> {
  throwIfAborted(signal);
  if (
    (!e.body.evicted &&
      !e.requestBody.evicted &&
      !e.body.previewDeferred &&
      !e.requestBody.previewDeferred) ||
    e.sourceStart === undefined ||
    e.sourceEnd === undefined
  )
    return e;
  const retained = sourceFor(analysis);
  if (!retained) throw new HarError('Capture configuration unavailable. Reimport the HAR.');
  const wrapped = new Blob([
    '{"log":{"entries":[',
    retained.file.slice(e.sourceStart, e.sourceEnd),
    ']}}',
  ]);
  const configured = retained.limits;
  // Wrapper bytes are not a new input file. Selected reads need bounded transient space
  // for both complete bodies and display-only previews, independently of import retention.
  const limits = {
    ...configured,
    fileBytes: null,
    totalBodyBytes: Math.min(Number.MAX_SAFE_INTEGER, configured.bodyBytes * 2 + PREVIEW_CHARS * 6),
  };
  for await (const row of streamEntries(wrapped, limits, undefined, signal)) {
    const full = await analyzeEntry(row.raw, e.id, limits, { bytes: 0, nodes: 0 });
    throwIfAborted(signal);
    if (!sameBodyEvidence(e.body, full.body) || !sameBodyEvidence(e.requestBody, full.requestBody))
      throw new HarError(
        'The local file changed or could not be reread consistently. Reimport the HAR.',
        'SOURCE_CHANGED',
      );
    return {
      ...e,
      body: restoreBodyDisplay(e.body, full.body),
      requestBody: restoreBodyDisplay(e.requestBody, full.requestBody),
    };
  }
  throw new HarError(
    'The local file changed or could not be reread consistently. Reimport the HAR.',
    'SOURCE_CHANGED',
  );
}
