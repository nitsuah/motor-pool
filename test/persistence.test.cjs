const { describe, it } = require('vitest');
const { shouldAllowShellExecution } = require('../../modules/persistence.js');

describe('job-queue fencing', () => {
  it('allows shell execution in development', () => {
    process.env.NODE_ENV = 'development';
    expect(shouldAllowShellExecution()).toBe(true);
  });

  it('refuses shell execution in non-development', () => {
    process.env.NODE_ENV = 'production';
    expect(shouldAllowShellExecution()).toBe(false);
  });
});