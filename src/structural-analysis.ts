import { ExactCache } from './exact-cache.js';
import { STRUCTURE_LIMITS } from './structured.js';
import { decomposeHeaders } from './header-slots.js';
import { decomposeBody, type ResponseSlot, type ResponseSlots } from './response-slots.js';
import {
  capturedRequestText,
  slotInputs,
  INPUT_LIMITS,
  inputStorageBytes,
  type InputValue,
} from './request-evidence.js';
import {
  classifyCohort,
  prepareCohortReflections,
  type CohortIdentity,
  type CohortObservation,
} from './cohort-slots.js';
import { responseMimeIdentity } from './body.js';
import { record } from './parse.js';
import type { RequestRow } from './request-index.js';
import type { Entry, NormalizationRule } from './types.js';

interface Observation extends ResponseSlots {
  inputs: readonly InputValue[];
  captured: string;
  diagnostics: readonly ResponseSlot[];
  emptyText?: ResponseSlots;
  body: ResponseSlots;
}
export interface StructuralIdentity extends CohortIdentity {
  cohort: string;
  normalizations: NormalizationRule[];
}

/** Inference data belongs to one analysis and is captured before preview eviction. */
export class StructuralAnalysis {
  readonly stats = { work: 0, entryLimited: 0, candidateLimited: 0, captureLimited: 0 };
  private observations = new Map<number, Observation>();

  private bodyFeatures = new ExactCache<{ value?: ResponseSlots }>();
  private decompose(text: string, mime: string): ResponseSlots | undefined {
    const key = JSON.stringify([
      mime,
      text,
      STRUCTURE_LIMITS.bytes,
      STRUCTURE_LIMITS.fields,
      STRUCTURE_LIMITS.nodes,
      STRUCTURE_LIMITS.depth,
      STRUCTURE_LIMITS.valueChars,
    ]);
    const found = this.bodyFeatures.get(key);
    if (found) return found.value;
    const raw = decomposeBody(text, mime);
    const value = raw
      ? Object.freeze({
          ...raw,
          slots: Object.freeze(
            raw.slots.map((slot) =>
              Object.freeze({ ...slot, path: JSON.stringify(['body', slot.path]) }),
            ),
          ),
        })
      : undefined;
    const bytes = value
      ? 96 +
        value.skeleton.length * 2 +
        value.slots.reduce((n, slot) => n + 96 + 2 * (slot.path.length + slot.value.length), 0)
      : 32;
    this.bodyFeatures.set(key, { value }, bytes);
    return value;
  }

  observe(entry: Entry, row: RequestRow | undefined, raw: unknown): number {
    if (
      entry.skipped ||
      entry.responseMimeAmbiguous ||
      (!entry.body.hash && entry.body.state !== 'missing')
    )
      return 0;
    let inputs = slotInputs(entry, row, raw, () => this.stats.candidateLimited++);
    const rawRequest = capturedRequestText(entry, raw);
    // Application parse failure does not invalidate complete captured bytes or
    // valid response syntax. Keep only complete metadata and the whole raw body,
    // never partial application fields, as request reflection candidates.
    if (!inputs && row?.categories.has('Incomplete') && rawRequest !== undefined) {
      const categories = new Map(row.categories);
      for (const kind of ['Incomplete', 'JSON', 'XML', 'Form', 'Multipart'])
        categories.delete(kind);
      inputs = slotInputs(entry, { ...row, categories }, raw, () => this.stats.candidateLimited++);
      const candidate = { value: rawRequest, source: 'Captured raw body' };
      if (
        inputs &&
        rawRequest.length <= INPUT_LIMITS.valueChars &&
        inputs.length < INPUT_LIMITS.values &&
        inputs.reduce((n, value) => n + inputStorageBytes(value), 0) +
          inputStorageBytes(candidate) <=
          INPUT_LIMITS.bytes
      )
        inputs.push(candidate);
    }
    inputs ??= [];
    const interpret = entry.body.state === 'text' && (entry.body.bytes ?? Infinity) <= 64 * 1024;
    const content = interpret ? record(record(record(raw).response).content) : {};
    if (
      content.encoding === 'base64' &&
      typeof content.text === 'string' &&
      content.text.length > 90 * 1024
    )
      return 0;
    let text = interpret ? entry.body.text : undefined;
    if (text === undefined && typeof content.text === 'string') {
      if (content.text.length > 90 * 1024) return 0;
      try {
        text =
          content.encoding === 'base64'
            ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
                Uint8Array.from(atob(content.text.replace(/[\t\n\f\r ]/g, '')), (c) =>
                  c.charCodeAt(0),
                ),
              )
            : content.text;
      } catch {
        return 0;
      }
    }
    const body = (text === undefined
      ? undefined
      : this.decompose(
          text,
          entry.body.shapeKind === 'Detected JSON canonical values'
            ? 'application/json'
            : entry.mime,
        )) ?? {
      skeleton: JSON.stringify(['complete-body', entry.body.shape ?? entry.body.hash]),
      slots: [],
    };
    const headers = decomposeHeaders(entry, record(raw).startedDateTime);
    if (!headers) return 0;
    const combine = (body: ResponseSlots): ResponseSlots => ({
      skeleton: JSON.stringify([headers.skeleton, body.skeleton]),
      slots: headers.slots.length ? [...headers.slots, ...body.slots] : body.slots,
    });
    const { slots, skeleton } = combine(body);
    // A generic text response may become valid JSON when an explicit input is
    // empty (for example, a bracketed error value). Keep typed JSON primary.
    // This alternate can only extend a text reflection established by other rows.
    const alternateBody =
      entry.body.shapeKind === 'Detected JSON canonical values' &&
      /^text\/plain(?:;|$)/i.test(entry.mime) &&
      inputs.some((v) => v.value === '') &&
      text !== undefined
        ? this.decompose(text, 'text/plain')
        : undefined;
    const emptyText = alternateBody ? combine(alternateBody) : undefined;
    this.observations.set(entry.id, {
      skeleton,
      slots,
      inputs,
      captured: JSON.stringify([entry.responseHeaders, entry.body.hash ?? 'body-not-captured']),
      emptyText,
      diagnostics: headers.diagnostics,
      body,
    });
    return (
      256 +
      2 * (JSON.stringify(entry.responseHeaders).length + (entry.body.hash?.length ?? 0)) +
      (emptyText
        ? 2 * emptyText.skeleton.length +
          emptyText.slots.reduce((n, s) => n + 96 + 2 * (s.path.length + s.value.length), 0)
        : 0) +
      headers.diagnostics.reduce((n, s) => n + 96 + 2 * (s.path.length + s.value.length), 0) +
      2 * skeleton.length +
      slots.reduce((n, s) => n + 96 + 2 * (s.path.length + s.value.length), 0) +
      inputs.reduce((n, value) => n + inputStorageBytes(value), 0)
    );
  }

  // Keep first and last occurrences of an exact evidence combination. This
  // preserves both insertion order and last-value wins in observation maps.
  // Reflection inputs, occurrence identities and clock-dependent slots are
  // part of the key; response equality alone is insufficient.
  private compactCohort(rows: CohortObservation[]) {
    const aliases = new Map<number, number[]>();
    if (rows.length < 64) return { rows, aliases };
    type Unit = {
      first: CohortObservation;
      last: CohortObservation;
      firstAt: number;
      lastAt: number;
      ids: number[];
    };
    const index = new ExactCache<Unit>();
    const units: Unit[] = [];
    for (let at = 0; at < rows.length; at++) {
      const row = rows[at];
      const key = JSON.stringify([
        row.observation,
        row.slots,
        row.inputs,
        this.observations.get(row.id)!.diagnostics,
      ]);
      if (key.length > 16 * 1024) return { rows, aliases };
      const found = index.get(key);
      if (found) {
        found.last = row;
        found.lastAt = at;
        found.ids.push(row.id);
      } else {
        const unit = { first: row, last: row, firstAt: at, lastAt: at, ids: [row.id] };
        units.push(unit);
        index.set(key, unit, 64);
      }
      // Do not pay for compaction on predominantly unique evidence.
      if ((at === 63 && units.length > 48) || units.length > 4096) return { rows, aliases };
    }
    const kept: { row: CohortObservation; at: number }[] = [];
    for (const unit of units) {
      kept.push({ row: unit.first, at: unit.firstAt });
      if (unit.ids.length > 1) {
        kept.push({ row: unit.last, at: unit.lastAt });
        aliases.set(unit.first.id, unit.ids.slice(0, -1));
        aliases.set(unit.last.id, [unit.last.id]);
      }
    }
    kept.sort((a, b) => a.at - b.at);
    return { rows: kept.map((item) => item.row), aliases };
  }

  reviewStructure(id: number): ResponseSlots | undefined {
    return this.observations.get(id)?.body;
  }

  releaseObservations(): void {
    this.observations.clear();
  }

  classify(entries: readonly Entry[]): Map<number, StructuralIdentity> {
    const cohorts = new Map<string, CohortObservation[]>();
    const alternatives = new Map<string, CohortObservation[]>();
    for (const entry of entries) {
      const data = this.observations.get(entry.id);
      if (!data || entry.status === null || entry.transportErrorUnavailable) continue;
      const key = (skeleton: string) =>
        JSON.stringify([
          entry.endpoint,
          entry.status,
          responseMimeIdentity(entry),
          entry.transportError,
          skeleton,
        ]);
      const observation = {
        id: entry.id,
        observation: data.captured,
        slots: data.slots,
        inputs: data.inputs,
      };
      const primaryKey = key(data.skeleton),
        rows = cohorts.get(primaryKey) ?? [];
      rows.push(observation);
      cohorts.set(primaryKey, rows);
      if (data.emptyText) {
        const alternateKey = key(data.emptyText.skeleton),
          rows = alternatives.get(alternateKey) ?? [];
        rows.push({
          ...observation,
          slots: data.emptyText.slots,
          inputs: data.inputs.filter((v) => v.value === ''),
        });
        alternatives.set(alternateKey, rows);
      }
    }
    const identities = new Map<number, StructuralIdentity>();
    const limited = new Set<number>();
    const classify = (cohort: string, originalRows: CohortObservation[], extension = false) => {
      const { rows, aliases: originalIds } = this.compactCohort(originalRows);
      const exhausted = new Set<number>();
      const onLimit = (id: number) => {
        for (const original of originalIds.get(id) ?? [id]) {
          exhausted.add(original);
          if (!limited.has(original)) {
            limited.add(original);
            this.stats.entryLimited++;
          }
        }
      };
      const onWork = (n: number) => (this.stats.work += n);
      const work = prepareCohortReflections(
        rows.map((row) => ({
          ...row,
          slots: [...row.slots, ...this.observations.get(row.id)!.diagnostics],
        })),
        onLimit,
        onWork,
      );
      const classifyRows = (members: CohortObservation[], allowIdentifierDistribution = true) =>
        classifyCohort(members, onLimit, onWork, work, allowIdentifierDistribution);
      const classified = classifyRows(rows);
      // Sparse header passes retain literal values unless cohort evidence supports normalization.
      // Sparse per-occurrence passes avoid a rows × union-of-header-names allocation.
      const fields = new Map<string, CohortObservation[]>();
      const capturedHeaders = new Map<number, string>();
      for (const row of rows) {
        const slots = this.observations.get(row.id)!.diagnostics;
        capturedHeaders.set(row.id, JSON.stringify(slots));
        for (const slot of slots) {
          const members = fields.get(slot.path) ?? [];
          members.push({ ...row, slots: [slot] });
          fields.set(slot.path, members);
        }
      }
      const headerNoise = new Set<number>();
      const headerReflections = new Set<number>();
      const aliases = new Map(
        [...classified].map(([id, value]) => [
          id,
          new Map(value.reflectedValues.map((value, i) => [value, i])),
        ]),
      );
      const headerParts = new Map(rows.map((row) => [row.id, [] as unknown[]]));
      for (const path of [...fields.keys()].sort()) {
        const members = fields.get(path)!;
        if (members.every((row) => exhausted.has(row.id))) continue;
        const value = members[0].slots[0].value;
        if (members.every((row) => row.slots[0].value === value)) {
          // Constant fields need no inference, but their presence, occurrence
          // and literal value must still participate in the final identity.
          const literal = [path, ['literal', value]];
          for (const row of members)
            if (!exhausted.has(row.id)) headerParts.get(row.id)!.push(literal);
          continue;
        }
        // Generic identifier diversity can describe a small policy vocabulary.
        // Headers rely on recognized formats or corroborated reflection.
        const headers = classifyRows(members, false);
        for (const [id, header] of headers) {
          // Keep mixed-cohort evidence intact, but exhausted rows use literal
          // captured headers and do not need parsed/remapped identities.
          if (exhausted.has(id)) continue;
          if (header.noise) headerNoise.add(id);
          if (header.reflection) headerReflections.add(id);
          const bindings = aliases.get(id)!;
          const remap = (part: unknown): unknown => {
            if (Array.isArray(part)) return part.map(remap);
            if (typeof part === 'object' && part !== null && 'reflected' in part) {
              const token = part as { reflected: number; encoding: string };
              const value = header.reflectedValues[token.reflected];
              if (!bindings.has(value)) bindings.set(value, bindings.size);
              return { ...token, reflected: bindings.get(value) };
            }
            return part;
          };
          headerParts.get(id)!.push([path, remap(JSON.parse(header.key))]);
        }
      }
      for (const [id, original] of classified) {
        const parts = exhausted.has(id)
          ? ['literal', capturedHeaders.get(id)]
          : headerParts.get(id)!;
        const identity = {
          ...original,
          key: JSON.stringify([original.key, parts]),
          reflection: original.reflection || (!exhausted.has(id) && headerReflections.has(id)),
          noise: original.noise || (!exhausted.has(id) && headerNoise.has(id)),
          noisePaths: [
            ...original.noisePaths,
            ...(!exhausted.has(id) && headerNoise.has(id) ? [JSON.stringify(['header'])] : []),
          ],
        };
        if (extension && !identity.reflection) continue;
        const output: StructuralIdentity = {
          ...identity,
          cohort,
          normalizations: [
            ...new Set(
              identity.noisePaths.map((path) => {
                const section = JSON.parse(path)[0];
                return section === 'header'
                  ? ('response-headers' as const)
                  : section === 'cookie-occurrence'
                    ? ('cookie-rotation' as const)
                    : ('response-telemetry' as const);
              }),
            ),
          ],
        };
        for (const original of originalIds.get(id) ?? [id]) identities.set(original, output);
      }
    };
    for (const [cohort, rows] of cohorts) classify(cohort, rows);
    for (const [cohort, rows] of alternatives) {
      const peers = cohorts.get(cohort);
      if (peers && peers.length >= 2) classify(cohort, [...peers, ...rows], true);
    }
    return identities;
  }
}
