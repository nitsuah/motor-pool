import { describe, it, expect } from 'vitest';
import { loadModelManifest, filterModelsByManifest } from '../modules/llm-config.js';

describe('loadModelManifest', () => {
  it('returns null for nonexistent file', () => {
    const result = loadModelManifest('/nonexistent.json');
    expect(result).toBeNull();
  });
});

describe('filterModelsByManifest', () => {
  const models = [
    { name: 'llama3.1:8b-instruct-q4_K_M', model: 'llama3.1:8b-instruct-q4_K_M' },
    { name: 'mistral:7b-instruct-q4_K_M', model: 'mistral:7b-instruct-q4_K_M' },
    { name: 'codellama:7b-instruct-q4_K_M', model: 'codellama:7b-instruct-q4_K_M' },
  ];

  it('returns unchanged when manifest is null', () => {
    const result = filterModelsByManifest(models, null);
    expect(result).toEqual(models);
  });

  it('returns unchanged when enabled is empty array', () => {
    const result = filterModelsByManifest(models, { enabled: [] });
    expect(result).toEqual(models);
  });

  it('keeps only models whose name matches enabled', () => {
    const result = filterModelsByManifest(models, { enabled: ['llama3.1:8b-instruct-q4_K_M'] });
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('llama3.1:8b-instruct-q4_K_M');
  });

  it('keeps only models whose model field matches enabled', () => {
    const result = filterModelsByManifest(models, { enabled: ['mistral:7b-instruct-q4_K_M'] });
    expect(result).toHaveLength(1);
    expect(result[0].model).toBe('mistral:7b-instruct-q4_K_M');
  });

  it('returns unchanged when no models match enabled', () => {
    const result = filterModelsByManifest(models, { enabled: ['nonexistent:model'] });
    expect(result).toEqual(models);
  });
});
