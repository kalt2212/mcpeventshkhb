import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { HomebridgeEventsPlatform, PLATFORM_ALIAS, PLUGIN_NAME, register } from '../src/platform.js';

/** A stand-in for the Homebridge API: records registrations and exposes lifecycle events. */
function fakeApi() {
  const events = new EventEmitter();
  const registered: Array<{ plugin: string; platform: string; ctor: unknown }> = [];
  const api = {
    on: (event: string, listener: () => void) => {
      events.on(event, listener);
      return api;
    },
    registerPlatform: (plugin: string, platform: string, ctor: unknown) => {
      registered.push({ plugin, platform, ctor });
    },
    emit: (event: string) => events.emit(event),
    registered,
  };
  return api;
}

function fakeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), log: vi.fn() };
}

const goodConfig = { platform: PLATFORM_ALIAS, url: 'http://127.0.0.1:8581', username: 'admin', password: 'pw' };

/** A source double the platform can start and stop without a real Homebridge. */
function fakeStart() {
  const calls: string[] = [];
  return {
    calls,
    start: vi.fn(async () => {
      calls.push('start');
    }),
    stop: vi.fn(async () => {
      calls.push('stop');
    }),
  };
}

describe('registration', () => {
  it('registers the platform under the plugin name and alias', () => {
    const api = fakeApi();
    register(api as never);
    expect(api.registered).toHaveLength(1);
    expect(api.registered[0]!.plugin).toBe(PLUGIN_NAME);
    expect(api.registered[0]!.platform).toBe(PLATFORM_ALIAS);
    expect(api.registered[0]!.ctor).toBe(HomebridgeEventsPlatform);
  });

  it('uses the same alias as config.schema.json', async () => {
    const schema = JSON.parse((await import('node:fs')).readFileSync(new URL('../config.schema.json', import.meta.url), 'utf8'));
    expect(schema.pluginAlias).toBe(PLATFORM_ALIAS);
    expect(schema.pluginType).toBe('platform');
  });
});

describe('constructor', () => {
  it('accepts (log, config, api) and keeps the config without starting anything', () => {
    const api = fakeApi();
    const log = fakeLog();
    const start = fakeStart();
    const platform = new HomebridgeEventsPlatform(log as never, goodConfig as never, api as never, { createRunner: () => start as never });
    expect(platform).toBeInstanceOf(HomebridgeEventsPlatform);
    expect(start.start).not.toHaveBeenCalled();
  });

  it('rejects a missing config by logging an error and never starting', () => {
    const api = fakeApi();
    const log = fakeLog();
    const start = fakeStart();
    new HomebridgeEventsPlatform(log as never, undefined as never, api as never, { createRunner: () => start as never });
    api.emit('didFinishLaunching');
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('platform block is missing'));
    expect(start.start).not.toHaveBeenCalled();
  });

  it('rejects a malformed config (missing url) and never starts', () => {
    const api = fakeApi();
    const log = fakeLog();
    const start = fakeStart();
    new HomebridgeEventsPlatform(log as never, { platform: PLATFORM_ALIAS, username: 'a', password: 'b' } as never, api as never, { createRunner: () => start as never });
    api.emit('didFinishLaunching');
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('url'));
    expect(start.start).not.toHaveBeenCalled();
  });

  it('rejects an unknown key so a typo is visible', () => {
    const api = fakeApi();
    const log = fakeLog();
    const start = fakeStart();
    new HomebridgeEventsPlatform(log as never, { ...goodConfig, prot: ['x'] } as never, api as never, { createRunner: () => start as never });
    api.emit('didFinishLaunching');
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('prot'));
    expect(start.start).not.toHaveBeenCalled();
  });
});

describe('lifecycle', () => {
  it('starts on didFinishLaunching', async () => {
    const api = fakeApi();
    const log = fakeLog();
    const start = fakeStart();
    new HomebridgeEventsPlatform(log as never, goodConfig as never, api as never, { createRunner: () => start as never });
    api.emit('didFinishLaunching');
    await vi.waitFor(() => expect(start.start).toHaveBeenCalledTimes(1));
  });

  it('stops cleanly on shutdown after it started', async () => {
    const api = fakeApi();
    const log = fakeLog();
    const start = fakeStart();
    new HomebridgeEventsPlatform(log as never, goodConfig as never, api as never, { createRunner: () => start as never });
    api.emit('didFinishLaunching');
    await vi.waitFor(() => expect(start.start).toHaveBeenCalled());
    api.emit('shutdown');
    await vi.waitFor(() => expect(start.stop).toHaveBeenCalledTimes(1));
    expect(start.calls).toEqual(['start', 'stop']);
  });

  it('shutdown before launch is a no-op and does not throw', () => {
    const api = fakeApi();
    const log = fakeLog();
    const start = fakeStart();
    new HomebridgeEventsPlatform(log as never, goodConfig as never, api as never, { createRunner: () => start as never });
    expect(() => api.emit('shutdown')).not.toThrow();
    expect(start.stop).not.toHaveBeenCalled();
  });

  it('a failed start is logged and does not crash Homebridge', async () => {
    const api = fakeApi();
    const log = fakeLog();
    const failing = { start: vi.fn(async () => { throw new Error('boom'); }), stop: vi.fn(async () => {}) };
    new HomebridgeEventsPlatform(log as never, goodConfig as never, api as never, { createRunner: () => failing as never });
    api.emit('didFinishLaunching');
    await vi.waitFor(() => expect(log.error).toHaveBeenCalledWith(expect.stringContaining('boom')));
  });
});

describe('packaging', () => {
  it('imports homebridge only as types, so it is not a runtime dependency', async () => {
    const text = (await import('node:fs')).readFileSync(new URL('../src/platform.ts', import.meta.url), 'utf8');
    const runtime = [...text.matchAll(/^import\s+(?!type\s)[^'"]*from\s+['"]homebridge['"]/gm)];
    expect(runtime).toHaveLength(0);
  });
});
