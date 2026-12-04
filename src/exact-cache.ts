/** Bounded per-operation memoization. Keys are complete source strings, never fingerprints. */
export class ExactCache<T> {
  private values = new Map<string, { value: T; bytes: number }>();
  private used = 0;
  readonly maximumBytes: number;
  readonly maximumEntries: number;
  constructor(maximumBytes = 1024 * 1024, maximumEntries = 4096) {
    this.maximumBytes = maximumBytes;
    this.maximumEntries = maximumEntries;
  }
  get bytes() {
    return this.used;
  }
  get size() {
    return this.values.size;
  }
  get(key: string): T | undefined {
    const found = this.values.get(key);
    if (!found) return undefined;
    this.values.delete(key);
    this.values.set(key, found);
    return found.value;
  }
  set(key: string, value: T, valueBytes: number): void {
    const bytes = 96 + key.length * 2 + valueBytes;
    if (bytes > this.maximumBytes || this.maximumEntries < 1) return;
    const previous = this.values.get(key);
    if (previous) {
      this.used -= previous.bytes;
      this.values.delete(key);
    }
    while (
      this.values.size &&
      (this.used + bytes > this.maximumBytes || this.values.size >= this.maximumEntries)
    ) {
      const first = this.values.keys().next().value!;
      this.used -= this.values.get(first)!.bytes;
      this.values.delete(first);
    }
    this.values.set(key, { value, bytes });
    this.used += bytes;
  }
}
