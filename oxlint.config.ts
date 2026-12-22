import { defineConfig } from 'oxlint';

// Oxlint config for adguard-agent.
//
// Unlike ESLint, oxlint has no single "recommended" preset. Rules are
// grouped into categories (`correctness`, `suspicious`, `restriction`,
// `pedantic`, `style`, `perf`, `nursery`). We enable only `correctness`
// (error), the closest match to the previous `eslint:recommended` +
// `tseslint:recommended` safety-critical rules. The stricter/stylistic
// categories (`suspicious`, `restriction`, `pedantic`, `style`) are left
// off: they forbid idiomatic modern TypeScript that the previous ESLint
// config never enforced.
export default defineConfig({
  env: {
    node: true,
    es2022: true,
  },
  categories: {
    correctness: 'error',
  },
  // The previous ESLint config extended `tseslint:recommended`, so keep the
  // `typescript` plugin enabled. Plugins not listed here are disabled — the
  // project never used them, and oxlint would otherwise fire rules the old
  // config never enforced. Core `oxc`/`eslint` rules are always active and
  // are not affected by this list.
  plugins: ['typescript'],
  rules: {
    'no-unused-vars': [
      'error',
      {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
      },
    ],
  },
});
