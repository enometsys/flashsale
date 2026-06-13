import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // Stress tests fire thousands of concurrent requests; give them room.
    testTimeout: 60_000,
    hookTimeout: 30_000,
    // Integration/stress tests share a single Redis instance, so keep test
    // files from running in parallel against the same keys.
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: ['src/index.ts', 'src/seed.ts'],
      // Ratchet, not aspiration: floors sit just under the measured baseline
      // so a regression fails CI.
      thresholds: { statements: 85, branches: 78, functions: 85, lines: 85 },
    },
  },
});
