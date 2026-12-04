import { responseMimeIdentity } from './body.js';
import type { ResponseSlots } from './response-slots.js';
import type { StructuralAnalysis } from './structural-analysis.js';
import { structuredFormat } from './structured.js';
import { isBareNumeric } from './value-grammar.js';
import { HarError } from './errors.js';
import { resolvePageSize } from './limits.js';
import { REVIEW_COUNT } from './types.js';
import type { Analysis, Entry, Group, ReviewPage, ReviewPattern, ReviewQuery } from './types.js';

type Pattern = Group | { partitions: Group[]; requestCount: number };

interface ReviewIndex {
  patterns: Pattern[];
  patternByEntry: Uint32Array;
  offsetByEntry: Uint32Array;
}

const indexes = new WeakMap<Group[], ReviewIndex>();

/** Mask complete numeric values for review ordering only. */
function pattern(entry: Entry, structure: ResponseSlots | undefined): string | undefined {
  if (
    !structure ||
    structure.lexicalOnly ||
    entry.status === null ||
    entry.transportErrorUnavailable ||
    (entry.body.shapeKind !== 'Detected JSON canonical values' &&
      !structuredFormat(entry.mime) &&
      !/^text\/html(?:;|$)/i.test(entry.mime))
  )
    return;
  let hasNumeric = false;
  const values = structure.slots.map((slot) => {
    const numeric = slot.type === 'number' || (slot.type === 'string' && isBareNumeric(slot.value));
    hasNumeric ||= numeric;
    return [slot.type, numeric ? null : slot.value];
  });
  if (!hasNumeric) return;
  return JSON.stringify([
    entry.endpoint,
    entry.status,
    responseMimeIdentity(entry),
    entry.responseHeaderFingerprint,
    entry.transportError,
    structure.skeleton,
    values,
  ]);
}

/** Round robin in first-seen pattern order. Each queue keeps capture order. */
export function interleavePatterns(
  groups: Group[],
  entries: readonly Entry[],
  structural?: StructuralAnalysis,
): Group[] {
  const queues = new Map<string, Group[]>();
  for (const group of groups) {
    const key =
      pattern(entries[group.representative], structural?.reviewStructure(group.representative)) ??
      group.id;
    const queue = queues.get(key);
    if (queue) queue.push(group);
    else queues.set(key, [group]);
  }
  const indexLength = groups.length > 1 ? entries.length : 0;
  const patternByEntry = new Uint32Array(indexLength);
  const offsetByEntry = new Uint32Array(indexLength);
  const patterns = [...queues.values()].map((partitions, patternId): Pattern => {
    let requestCount = 0;
    for (let offset = 0; offset < partitions.length; offset++) {
      const group = partitions[offset];
      if (indexLength) {
        patternByEntry[group.representative] = patternId;
        offsetByEntry[group.representative] = offset;
      }
      requestCount += group.members.length;
    }
    return partitions.length === 1 ? partitions[0] : { partitions, requestCount };
  });
  const index = { patterns, patternByEntry, offsetByEntry };
  if (queues.size <= 1 || queues.size === groups.length) {
    indexes.set(groups, index);
    return groups;
  }

  const ordered: Group[] = [];
  let active = [...queues.values()];
  let round = 0;
  for (; active.length > 1; round++) {
    const remaining: Group[][] = [];
    for (const queue of active) {
      ordered.push(queue[round]);
      if (round + 1 < queue.length) remaining.push(queue);
    }
    active = remaining;
  }
  if (active.length) {
    const [last] = active;
    for (; round < last.length; round++) ordered.push(last[round]);
  }
  indexes.set(ordered, index);
  return ordered;
}

/** A bounded first pass over the same partitions, with capture-local continuation cursors. */
export function reviewPage(analysis: Analysis, query: ReviewQuery = {}): ReviewPage {
  if (!query || typeof query !== 'object' || Array.isArray(query))
    throw new HarError('Invalid review query.', 'INVALID_ARGUMENT');
  const { count = REVIEW_COUNT, offset = 0, pattern } = query;
  resolvePageSize(count);
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new HarError('Review offset must be a nonnegative integer.', 'INVALID_ARGUMENT');
  const index = indexes.get(analysis.outcomes)!;
  let groups = analysis.outcomes;
  if (pattern !== undefined) {
    if (!Number.isSafeInteger(pattern) || pattern < 0 || pattern >= index.patterns.length)
      throw new HarError('Review pattern unavailable.', 'INVALID_ARGUMENT');
    const selected = index.patterns[pattern];
    groups = 'partitions' in selected ? selected.partitions : [selected];
  }

  const cards = new Map<number, ReviewPattern>();
  const examples = groups.slice(offset, offset + count).map((group) => {
    const representative = group.representative;
    const id = index.patternByEntry[representative] ?? 0;
    const item = index.patterns[id];
    let card = cards.get(id);
    if (!card) {
      const partitions = 'partitions' in item ? item.partitions : [item];
      card = {
        id,
        label: partitions[0].label,
        partitionCount: partitions.length,
        requestCount: 'partitions' in item ? item.requestCount : item.members.length,
        nextOffset: null,
      };
      cards.set(id, card);
    }
    const next = (index.offsetByEntry[representative] ?? 0) + 1;
    card.nextOffset = next < card.partitionCount ? next : null;
    return { pattern: id, partition: group.id, representative };
  });
  const next = offset + examples.length;
  return {
    examples,
    patterns: [...cards.values()],
    total: groups.length,
    totalPatterns: index.patterns.length,
    patternsOutsidePage: index.patterns.length - cards.size,
    nextOffset: next < groups.length ? next : null,
  };
}
