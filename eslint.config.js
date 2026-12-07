/**
 * Minimal, high-signal ESLint setup.
 *
 * This is a bug net, not a style police: the project has no formatter and is not going to get one
 * (see AGENTS.md — "avoid formatting-only changes"). Every rule below catches something that is
 * almost certainly a real defect: a duplicated key that silently wins, code after a return, an
 * assignment to a constant, a comparison that is always true. Style rules stay out, so the config
 * does not fight the existing 66k lines.
 *
 * `no-undef` is enabled for server ESM modules (`src/**`, excluding `src/client/**`) with explicit
 * Node globals, and deliberately NOT enabled for browser scripts where globals are shared across
 * partials. ESLint's own `recommended` is not extended either — it drags style rules in.
 */
const bugNetRules = {
  'no-dupe-keys': 'error',
  'no-dupe-args': 'error',
  'no-dupe-class-members': 'error',
  'no-unreachable': 'error',
  'no-const-assign': 'error',
  'no-func-assign': 'error',
  'no-self-assign': 'error',
  'no-self-compare': 'error',
  'no-unexpected-multiline': 'error',
  'no-unsafe-negation': 'error',
  'no-unsafe-optional-chaining': 'error',
  'no-cond-assign': ['error', 'except-parens'],
  'no-constant-condition': ['error', { checkLoops: false }],
  'no-constant-binary-expression': 'error',
  'no-obj-calls': 'error',
  'no-sparse-arrays': 'error',
  'for-direction': 'error',
  'valid-typeof': 'error',
  'no-compare-neg-zero': 'error',
  'no-fallthrough': 'error',
  'no-redeclare': 'error',
  'no-case-declarations': 'error',
  'no-empty-pattern': 'error',
  'no-async-promise-executor': 'error',
  'no-misleading-character-class': 'error',
  'no-prototype-builtins': 'error',
  'no-useless-catch': 'error',
  'no-with': 'error',
  'require-atomic-updates': 'off'
};

const nodeGlobals = {
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  atob: 'readonly',
  Blob: 'readonly',
  BroadcastChannel: 'readonly',
  btoa: 'readonly',
  Buffer: 'readonly',
  clearImmediate: 'readonly',
  clearInterval: 'readonly',
  clearTimeout: 'readonly',
  console: 'readonly',
  crypto: 'readonly',
  DOMException: 'readonly',
  Event: 'readonly',
  EventTarget: 'readonly',
  fetch: 'readonly',
  File: 'readonly',
  FormData: 'readonly',
  global: 'readonly',
  globalThis: 'readonly',
  Headers: 'readonly',
  MessageChannel: 'readonly',
  MessagePort: 'readonly',
  navigator: 'readonly',
  performance: 'readonly',
  process: 'readonly',
  queueMicrotask: 'readonly',
  ReadableStream: 'readonly',
  Request: 'readonly',
  Response: 'readonly',
  setImmediate: 'readonly',
  setInterval: 'readonly',
  setTimeout: 'readonly',
  structuredClone: 'readonly',
  TextDecoder: 'readonly',
  TextEncoder: 'readonly',
  TransformStream: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  WebAssembly: 'readonly',
  WebSocket: 'readonly',
  WritableStream: 'readonly'
};

export default [
  {
    ignores: [
      'public/foliate/**',
      'public/**/*.min.js'
    ]
  },
  {
    files: [
      'src/**/*.js'
    ],
    ignores: [
      'src/client/**/*.js',
      'src/reader/**/*.js'
    ],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: nodeGlobals
    },
    linterOptions: {
      reportUnusedDisableDirectives: false
    },
    rules: {
      ...bugNetRules,
      'no-undef': 'error'
    }
  },
  {
    files: [
      'src/reader/**/*.js',
      'public/position-sync.js',
      'public/reader.js',
      'public/tap-zones.js',
      'public/reader-shared/**/*.js'
    ],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module'
    },
    linterOptions: {
      reportUnusedDisableDirectives: false
    },
    rules: bugNetRules
  },
  {
    files: [
      'src/client/**/*.js',
      'public/app.js',
      'public/book-ref.js',
      'public/decor.js',
      'public/sw.js'
    ],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script'
    },
    linterOptions: {
      reportUnusedDisableDirectives: false
    },
    rules: bugNetRules
  }
];
