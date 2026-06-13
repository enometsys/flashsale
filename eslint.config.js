// Flat ESLint config for the monorepo. Type-aware TS rules everywhere, plus
// React hooks + a11y rules for the SPA. Prettier owns formatting, so
// eslint-config-prettier disables any stylistic rules that would conflict.
//
// ESLint is held at 9.x deliberately: eslint-plugin-jsx-a11y peer-caps at ^9,
// so a 10.x bump fails resolution. Revisit when its peer range includes 10.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import unicorn from 'eslint-plugin-unicorn';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      '**/node_modules/**',
      '**/*.lua',
      // Vendored third-party bundle.
      'test/load/lib/k6-reporter.js',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,

  // Type-aware linting needs a TS project per file; the Project Service
  // resolves each file through its workspace tsconfig (including apps/web's
  // solution-style references).
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },

  // Plain-JS files (this config, the k6 script) have no TS project — exempt
  // them from the type-aware rule set.
  {
    files: ['**/*.js', '**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
  },

  // Repo-wide rules.
  {
    plugins: { unicorn },
    rules: {
      // Discourage stray console; CLI entrypoints opt out below / inline.
      'no-console': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      // File naming: kebab-case everywhere, PascalCase allowed for React components.
      'unicorn/filename-case': ['error', { cases: { kebabCase: true, pascalCase: true } }],
    },
  },

  // Node/back-end services and tooling.
  {
    files: ['services/**/*.ts', 'packages/**/*.ts', 'apps/web/vite.config.ts'],
    languageOptions: { globals: { ...globals.node } },
  },

  // React SPA.
  {
    files: ['apps/web/src/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { 'react-hooks': reactHooks, 'jsx-a11y': jsxA11y },
    rules: {
      ...reactHooks.configs.flat.recommended.rules,
      ...jsxA11y.flatConfigs.recommended.rules,
    },
  },

  // Tests (Vitest globals; console allowed for debugging). The unsafe-* family
  // is relaxed here: LightMyRequest's `.json()` and raw ioredis replies are
  // typed `any` by their libraries, and asserting through them is the whole
  // point of an integration test; `unbound-method`/`require-await` trip on
  // idiomatic vitest mock/stub patterns. Production code keeps all of them.
  {
    files: ['**/test/**/*.{ts,tsx}', '**/*.test.{ts,tsx}'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      'no-console': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/require-await': 'off',
    },
  },

  // k6 load script runs in the k6 runtime with its own globals; it isn't part of
  // the TS build, so relax the rules that don't apply there.
  {
    files: ['test/load/**/*.js'],
    languageOptions: {
      globals: { __ENV: 'readonly', __VU: 'readonly', __ITER: 'readonly', console: 'readonly' },
    },
    rules: { 'no-undef': 'off', 'no-console': 'off' },
  },

  prettier,
);
