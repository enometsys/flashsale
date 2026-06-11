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
    ignores: ['**/dist/**', '**/build/**', '**/coverage/**', '**/node_modules/**', '**/*.lua'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,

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
      ...reactHooks.configs['recommended-latest'].rules,
      ...jsxA11y.flatConfigs.recommended.rules,
    },
  },

  // Tests (Vitest globals; console allowed for debugging).
  {
    files: ['**/test/**/*.{ts,tsx}', '**/*.test.{ts,tsx}'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: { 'no-console': 'off' },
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
