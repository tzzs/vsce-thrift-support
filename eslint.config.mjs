// @ts-check

import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

/** Shared rule set applied to all packages. */
const sharedRules = {
  '@typescript-eslint/naming-convention': [
    'warn',
    {
      selector: 'variableLike',
      format: ['camelCase', 'PascalCase', 'UPPER_CASE'],
    },
    {
      // Allow `_` prefix for unused parameters
      selector: 'parameter',
      format: ['camelCase', 'PascalCase'],
      leadingUnderscore: 'allow',
      filter: { regex: '^_', match: true },
    },
  ],
  eqeqeq: ['error', 'always'],
  curly: 'warn',
  '@typescript-eslint/no-unused-vars': [
    'error',
    {
      argsIgnorePattern: '^_',
      caughtErrors: 'all',
      caughtErrorsIgnorePattern: '^_',
    },
  ],
  '@typescript-eslint/no-explicit-any': 'error',
  '@typescript-eslint/no-floating-promises': ['error', {ignoreVoid: true}],
  '@typescript-eslint/no-misused-promises': 'error',
  '@typescript-eslint/prefer-nullish-coalescing': 'warn',
  '@typescript-eslint/ban-ts-comment': 'error',
  '@typescript-eslint/strict-boolean-expressions': 'warn',
  'no-console': 'error',
};

/** Node.js globals shared by core and cli (no vscode). */
const nodeGlobals = {
  process: 'readonly',
  __dirname: 'readonly',
  __filename: 'readonly',
  console: 'readonly',
  global: 'readonly',
  NodeJS: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
};

export default [
  {
    ignores: [
      'out/**',
      'dist/**',
      '**/*.d.ts',
      'node_modules/**',
      'packages/*/out/**',
      'packages/*/dist/**',
      // Compiled JavaScript emitted next to the TypeScript sources.
      'packages/*/src/**/*.js',
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  // VS Code extension package (type-aware linting)
  {
    files: ['packages/vscode/src/**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: './tsconfig.json',
        sourceType: 'module',
      },
      globals: {
        ...nodeGlobals,
        TextDecoder: 'readonly',
        performance: 'readonly',
      },
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
    },
    rules: {
      ...tseslint.configs.recommendedTypeChecked.reduce(
        (acc, cfg) => ({...acc, ...(cfg.rules ?? {})}),
        {}
      ),
      ...sharedRules,
    },
  },
  // Core package (zero vscode dependency, type-aware linting)
  {
    files: ['packages/core/src/**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: './packages/core/tsconfig.json',
        sourceType: 'module',
      },
      globals: nodeGlobals,
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
    },
    rules: {
      ...tseslint.configs.recommendedTypeChecked.reduce(
        (acc, cfg) => ({...acc, ...(cfg.rules ?? {})}),
        {}
      ),
      ...sharedRules,
      // The core package must stay free of VS Code APIs so it can run in Node/CLI.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['vscode', 'vscode/*'],
              message: 'packages/core must not depend on the VS Code API.',
            },
          ],
        },
      ],
      // Allow console in core (no vscode.window available)
      'no-console': 'error',
    },
  },
  // The core error handler is the sanctioned console sink.
  {
    files: ['packages/core/src/utils/error-handler.ts'],
    rules: {
      'no-console': ['error', {allow: ['error']}],
    },
  },
  // CLI package (type-aware linting)
  {
    files: ['packages/cli/src/**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: './packages/cli/tsconfig.json',
        sourceType: 'module',
      },
      globals: {
        ...nodeGlobals,
        Buffer: 'readonly',
      },
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
    },
    rules: {
      ...tseslint.configs.recommendedTypeChecked.reduce(
        (acc, cfg) => ({...acc, ...(cfg.rules ?? {})}),
        {}
      ),
      ...sharedRules,
      // CLI writes to stdout/stderr by design
      'no-console': 'off',
    },
  },
  // Canonical test suites (CommonJS, executed by Mocha)
  {
    files: ['tests/src/**/*.js', 'tests/cli/**/*.js'],
    linterOptions: {
      // Test files carry directives for rules that only apply to package sources.
      reportUnusedDisableDirectives: 'off',
    },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: {
        require: 'readonly',
        module: 'writable',
        process: 'readonly',
        console: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        Buffer: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        describe: 'readonly',
        it: 'readonly',
        before: 'readonly',
        after: 'readonly',
        beforeEach: 'readonly',
        afterEach: 'readonly',
      },
    },
    rules: {
      // The TypeScript-only rules from the shared recommended sets do not apply to
      // CommonJS test files.
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/naming-convention': 'off',
      'no-unused-vars': 'off',
      'no-undef': 'off',
      'no-empty': 'off',
      'no-useless-escape': 'off',
      'no-useless-catch': 'off',
      'no-regex-spaces': 'off',
      // Test fixtures are written in a looser style than the package sources.
      curly: 'off',
      // Tests must exercise compiled output, never the TypeScript sources.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/packages/*/src/**'],
              message: 'Tests must import compiled output, not package sources.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "AssignmentExpression[left.type='MemberExpression'][left.object.object.name='Module'][left.object.property.name='prototype'][left.property.name='require']",
          message:
            'Do not override Module.prototype.require; the shared require hook installs the vscode mock.',
        },
        {
          selector: "Identifier[name=/^(createVscodeMock|installVscodeMock)$/]",
          message:
            'Canonical tests must use the shared vscode require hook, not a custom mock.',
        },
      ],
    },
  },
];
