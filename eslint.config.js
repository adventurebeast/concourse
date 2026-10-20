export default [
  {
    files: ['src/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: Object.fromEntries(
        [
          'URL',
          'fetch',
          'AbortController',
          'setTimeout',
          'clearTimeout',
          'setInterval',
          'clearInterval',
          'console',
          'TextDecoder'
        ].map((name) => [name, 'readonly'])
      )
    },
    rules: {
      'no-unused-vars': [
        'warn',
        { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true, varsIgnorePattern: '^_' }
      ],
      'no-undef': 'error',
      'no-empty': ['warn', { allowEmptyCatch: true }],
      'no-constant-condition': ['error', { checkLoops: false }],
      'no-dupe-keys': 'error',
      'no-dupe-args': 'error',
      'no-dupe-else-if': 'error',
      'no-unreachable': 'error',
      'no-cond-assign': ['error', 'except-parens'],
      'no-self-assign': 'error',
      'no-self-compare': 'error',
      'no-unsafe-negation': 'error',
      'no-unsafe-finally': 'error',
      'use-isnan': 'error',
      'valid-typeof': 'error',
      'no-fallthrough': 'error'
    }
  },
  {
    files: ['src/main/**/*.js', 'src/preload/**/*.js'],
    languageOptions: {
      globals: { process: 'readonly', Buffer: 'readonly', setImmediate: 'readonly' }
    }
  },
  {
    files: ['src/renderer/**/*.js'],
    languageOptions: {
      globals: Object.fromEntries(
        [
          'document',
          'self',
          'window',
          'CSS',
          'navigator',
          'Notification',
          'localStorage',
          'URLSearchParams',
          'location',
          'IntersectionObserver',
          'atob',
          'requestAnimationFrame',
          'ResizeObserver',
          'matchMedia'
        ].map((name) => [name, 'readonly'])
      )
    }
  },
  {
    ignores: ['out/**', 'release/**', 'node_modules/**', 'build/**', 'docs/**']
  }
]
