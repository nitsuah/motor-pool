import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: [
      'test/**/*.cjs',
      'test/**/*.mjs',
      'dashboard/tests/**/*.cjs',
      'dashboard/tests/**/*.mjs',
      'dashboard/tests/job-queue/fence.test.cjs',
      'dashboard/tests/job-queue/fence.test.js',
      'dashboard/tests/job-queue/fencing.test.cjs',
      'dashboard/tests/job-queue/fencing.test.mjs',
    ],
    assetsInclude: [
      '**/*.png',
      '**/*.jpg',
      '**/*.svg',
    ],
  },
});