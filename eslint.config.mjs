import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

const nodeGlobals = {
  process: 'readonly',
  console: 'readonly',
  setTimeout: 'readonly',
  fetch: 'readonly',
  Buffer: 'readonly',
  URL: 'readonly',
};

export default tseslint.config(
  { ignores: ['dist/', 'out/', 'release/', 'engine/', '.vscode-test/', 'node_modules/', 'test/e2e/out/'] },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': [
        'error',
        // node:test returns promises from describe/it; the runner tracks them itself.
        { allowForKnownSafeCalls: [{ from: 'package', name: ['describe', 'it', 'test'], package: 'node:test' }] },
      ],
      eqeqeq: 'error',
      curly: 'error',
    },
  },
  {
    files: ['**/*.mjs'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: nodeGlobals },
  },
  {
    // The browser test and the screenshot script run small functions inside the page.
    files: ['test/e2e/**/*.mjs', 'scripts/make-screenshot.mjs'],
    languageOptions: {
      globals: { ...nodeGlobals, window: 'readonly', document: 'readonly', getComputedStyle: 'readonly' },
    },
  },
);
