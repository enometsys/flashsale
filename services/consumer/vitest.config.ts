import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
      // Mirrors the server config: side-effect entrypoints (ops CLI, logger
      // construction) aren't unit-testable surface.
      exclude: ['src/replay-dlq.ts', 'src/logger.ts'],
      // Ratchet, not aspiration: floors sit just under the measured baseline so
      // a regression fails CI; raise them as the consumer loop gains coverage.
      thresholds: { statements: 60, branches: 70, functions: 65, lines: 60 },
    },
  },
});
