import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['test/**/*.test.js', 'test/**/*.test.mjs'],
    setupFiles: ['test/setup.js'],
  },
});