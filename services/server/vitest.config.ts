import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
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
    },
  },
});
