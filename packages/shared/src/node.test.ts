import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isMainModule } from './node.js';

// ---- isMainModule ----

describe('isMainModule', () => {
  it('returns true when the file URL matches process.argv[1]', () => {
    // Simulate Node being invoked as: node /some/script.js
    const script = '/some/script.js';
    const saved = process.argv[1];
    process.argv[1] = script;
    try {
      expect(isMainModule(pathToFileURL(script).href)).toBe(true);
    } finally {
      process.argv[1] = saved;
    }
  });

  it('returns false when the file URL does not match process.argv[1]', () => {
    const saved = process.argv[1];
    process.argv[1] = '/some/script.js';
    try {
      expect(isMainModule(pathToFileURL('/other/module.js').href)).toBe(false);
    } finally {
      process.argv[1] = saved;
    }
  });

  it('returns false when process.argv[1] is empty/undefined', () => {
    const saved = process.argv[1];
    // @ts-expect-error deliberately testing the undefined-guard branch
    process.argv[1] = undefined;
    try {
      expect(isMainModule('file:///some/script.js')).toBe(false);
    } finally {
      process.argv[1] = saved;
    }
  });

  it('handles paths with spaces (percent-encoding round-trip)', () => {
    // Hand-concatenation would produce "file:///path/my script.js" (invalid),
    // whereas pathToFileURL encodes the space as %20.  isMainModule uses
    // pathToFileURL on both sides so they compare equal.
    const script = '/path/my script.js';
    const saved = process.argv[1];
    process.argv[1] = script;
    try {
      const metaUrl = pathToFileURL(script).href; // file:///path/my%20script.js
      expect(metaUrl).toContain('%20');
      expect(isMainModule(metaUrl)).toBe(true);
    } finally {
      process.argv[1] = saved;
    }
  });

  it('paths with spaces: a naively-concatenated file URL does not match', () => {
    // Confirm that WITHOUT pathToFileURL the comparison would fail — which is
    // the exact bug the implementation is written to avoid.
    const script = '/path/my script.js';
    const saved = process.argv[1];
    process.argv[1] = script;
    try {
      const naiveUrl = `file://${script}`; // spaces not encoded
      expect(isMainModule(naiveUrl)).toBe(false);
    } finally {
      process.argv[1] = saved;
    }
  });
});
