import { configDefaults, defineConfig } from 'vitest/config';

// tsconfig compiles test/**/*.ts into build/, and Vitest's default include
// would then collect those compiled copies as a second, broken set of tests.
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, 'build/**'],
  },
});
