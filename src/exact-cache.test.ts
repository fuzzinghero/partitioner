import { expect, it } from 'vitest';
import { ExactCache } from './exact-cache.js';

it('bounds exact-key storage by bytes and entries and evicts least-recently-used evidence', () => {
  const cache = new ExactCache<string>(350, 2);
  cache.set('first', 'one', 6);
  cache.set('second', 'two', 6);
  expect(cache.get('first')).toBe('one');
  cache.set('third', 'three', 10);
  expect(cache.get('second')).toBeUndefined();
  expect(cache.get('first')).toBe('one');
  for (let i = 0; i < 200; i++) {
    cache.set(`input-${i}`, `result-${i}`, 24);
    expect(cache.bytes).toBeLessThanOrEqual(350);
    expect(cache.size).toBeLessThanOrEqual(2);
  }
  cache.set('oversized'.repeat(100), 'complete', 16);
  expect(cache.get('oversized'.repeat(100))).toBeUndefined();
});
