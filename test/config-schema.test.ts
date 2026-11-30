import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PLATFORM_ALIAS, validatePlatformConfig } from '../src/platform.js';

const schema = JSON.parse(readFileSync(new URL('../config.schema.json', import.meta.url), 'utf8')) as {
  pluginAlias: string;
  pluginType: string;
  schema: { type: string; required: string[]; properties: Record<string, { type?: string; default?: unknown; enum?: unknown[]; required?: unknown }> };
  layout: Array<{ type: string; title?: string; items: string[] }>;
};

describe('config.schema.json', () => {
  it('declares the platform type and the alias the plugin registers', () => {
    expect(schema.pluginType).toBe('platform');
    expect(schema.pluginAlias).toBe(PLATFORM_ALIAS);
  });

  it('is an object schema whose properties cover every platform setting', () => {
    expect(schema.schema.type).toBe('object');
    for (const key of ['url', 'username', 'password', 'debounceMs', 'dbPath', 'statePath', 'protected', 'numericSteps', 'logLevel']) {
      expect(schema.schema.properties[key], key).toBeDefined();
    }
  });

  it('lists the required fields at the schema level, not on each property', () => {
    expect([...schema.schema.required].sort()).toEqual(['password', 'url', 'username']);
    for (const prop of Object.values(schema.schema.properties)) expect(prop.required).toBeUndefined();
  });

  it('defaults debounceMs to 2000 and logLevel to info', () => {
    expect(schema.schema.properties.debounceMs!.default).toBe(2000);
    expect(schema.schema.properties.debounceMs!.type).toBe('integer');
    expect(schema.schema.properties.logLevel!.default).toBe('info');
    expect(schema.schema.properties.logLevel!.enum).toEqual(['error', 'warn', 'info', 'debug']);
  });

  it('lays every property out in exactly one section', () => {
    const laid = schema.layout.flatMap((s) => s.items);
    expect([...laid].sort()).toEqual(Object.keys(schema.schema.properties).sort());
    expect(new Set(laid).size).toBe(laid.length);
  });

  it('has sections with titles', () => {
    for (const section of schema.layout) expect(section.title?.length ?? 0).toBeGreaterThan(0);
  });

  it('a block that follows the schema passes the platform validator', () => {
    const sample = { platform: PLATFORM_ALIAS, url: 'http://127.0.0.1:8581', username: 'admin', password: 'pw', debounceMs: 2000, logLevel: 'info', protected: [], numericSteps: { Brightness: 10 } };
    expect(() => validatePlatformConfig(sample)).not.toThrow();
  });

  it('a negative debounce is rejected by the validator, matching the schema minimum', () => {
    expect(() => validatePlatformConfig({ url: 'http://x', username: 'a', password: 'b', debounceMs: -1 })).toThrow(/debounceMs/);
  });
});
