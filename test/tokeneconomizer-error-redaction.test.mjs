import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { safeTeError } from '../tools/tokeneconomizer/safe-error.mjs';

describe('safeTeError', () => {
  it('omits command arguments, output, and spawn details from failures', () => {
    const response = safeTeError({
      status: 500,
      error: 'te config set API_TOKEN=sentinel-secret failed',
      output: 'stdout sentinel-secret / stderr sentinel-secret',
      details: 'spawn details sentinel-secret',
    });
    assert.deepStrictEqual(response, {
      code: 'TE_COMMAND_FAILED',
      error: 'TokenEconomizer command failed',
    });
    assert.doesNotMatch(JSON.stringify(response), /sentinel-secret|stdout|stderr|spawn details/);
  });

  it('returns a stable timeout code without echoing the underlying error', () => {
    assert.deepStrictEqual(safeTeError({ status: 504, error: 'timeout sentinel-secret' }), {
      code: 'TE_TIMEOUT',
      error: 'TokenEconomizer command timed out',
    });
  });

  it('coerces string status "504" to TE_TIMEOUT', () => {
    assert.deepStrictEqual(safeTeError({ status: '504', error: 'timeout sentinel-secret' }), {
      code: 'TE_TIMEOUT',
      error: 'TokenEconomizer command timed out',
    });
  });

  it('returns TE_COMMAND_FAILED for null status', () => {
    assert.deepStrictEqual(safeTeError({ status: null, error: 'any error' }), {
      code: 'TE_COMMAND_FAILED',
      error: 'TokenEconomizer command failed',
    });
  });

  it('returns TE_COMMAND_FAILED for undefined status', () => {
    assert.deepStrictEqual(safeTeError({ status: undefined, error: 'any error' }), {
      code: 'TE_COMMAND_FAILED',
      error: 'TokenEconomizer command failed',
    });
  });

  it('returns TE_COMMAND_FAILED for nonnumeric status', () => {
    assert.deepStrictEqual(safeTeError({ status: 'abc', error: 'any error' }), {
      code: 'TE_COMMAND_FAILED',
      error: 'TokenEconomizer command failed',
    });
  });

  it('never includes supplied error string or details in returned JSON', () => {
    const response = safeTeError({
      status: 500,
      error: 'private error details',
      details: 'private details',
    });
    assert.doesNotMatch(JSON.stringify(response), /private error details|private details/);
  });
});
