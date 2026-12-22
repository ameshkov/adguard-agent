import Module from 'node:module';

const require = Module.createRequire(import.meta.url);
const ts6Path = require.resolve('@typescript/typescript6');
const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function patchedResolveFilename(request, parent, isMain, options) {
  if (
    request === 'typescript' &&
    typeof parent?.filename === 'string' &&
    parent.filename.includes('node_modules')
  ) {
    return originalResolveFilename.call(this, ts6Path, parent, isMain, options);
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

const tseslint = (await import('typescript-eslint')).default;

export default tseslint.config(
  { ignores: ['dist/', 'node_modules/', '.sdd/', 'qa/output/'] },
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
);
