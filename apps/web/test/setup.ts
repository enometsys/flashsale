import * as matchers from '@testing-library/jest-dom/matchers';
import { afterEach, expect, vi } from 'vitest';
import { cleanup } from '@testing-library/react';

// Register jest-dom matchers explicitly (rather than the auto-registering
// `/vitest` entry, which imports `vitest` internally and trips hoisted resolution).
expect.extend(matchers);

// jsdom/Node don't reliably provide a working localStorage here, so inject a
// minimal in-memory one.
const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
  key: (i: number) => [...store.keys()][i] ?? null,
  get length() {
    return store.size;
  },
});

afterEach(() => {
  cleanup();
  store.clear();
});
