import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/', 'node_modules/', 'data/'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Type-aware rules: an unhandled promise, a promise where a callback must be sync, a pointless
    // await, or a switch that misses a case of a union. TypeScript files only (they need types).
    files: ['**/*.ts'],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
    },
  },
  {
    // The bot talks to Discord only, through discord.js.
    files: ['src/**/*.ts'],
    rules: { 'no-restricted-globals': ['error', 'fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest'] },
  },
  {
    files: ['src/core/**/*.ts'],
    rules: {
      // src/core stays pure: no Discord, no SQL.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['discord.js', '@discordjs/*'], message: 'src/core must not depend on Discord.' },
            { group: ['node:sqlite', '../db/*', '../bot/*', '../web/*'], message: 'src/core is pure.' },
          ],
        },
      ],
    },
  },
);
