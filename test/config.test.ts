import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';

const env = { HOMEBRIDGE_URL: 'http://hb:8581', HOMEBRIDGE_USERNAME: 'admin', HOMEBRIDGE_PASSWORD: 'pw' };
const file = (content: string) => () => content;
const messageOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as Error).message;
  }
  throw new Error('expected a ConfigError');
};

describe('loadConfig', () => {
  it('reads the environment with safe defaults', () => {
    expect(loadConfig([], env)).toEqual({ url: 'http://hb:8581', username: 'admin', password: 'pw', allowSecurityControl: false, protectedAccessories: [], numericSteps: {}, watches: [] });
  });
  it('names the missing variable', () => {
    expect(messageOf(() => loadConfig([], { ...env, HOMEBRIDGE_URL: '' }))).toMatch(/^HOMEBRIDGE_URL is not set/);
    expect(messageOf(() => loadConfig([], { ...env, HOMEBRIDGE_PASSWORD: undefined }))).toMatch(/^HOMEBRIDGE_PASSWORD is not set/);
    expect(messageOf(() => loadConfig([], { ...env, HOMEBRIDGE_URL: 'hb:8581' }))).toMatch(/must start with http/);
  });
  it('refuses HTTP mode without a real token', () => {
    expect(messageOf(() => loadConfig(['--http'], env))).toMatch(/HOMEBRIDGE_EVENTS_TOKEN/);
    expect(messageOf(() => loadConfig(['--http'], { ...env, HOMEBRIDGE_EVENTS_TOKEN: 'short' }))).toMatch(/at least 16/);
    expect(loadConfig(['--http', '--port', '9000'], { ...env, HOMEBRIDGE_EVENTS_TOKEN: 'x'.repeat(24) }).http).toEqual({ host: '127.0.0.1', port: 9000, token: 'x'.repeat(24) });
  });
  it('reads flags', () => {
    expect(loadConfig(['--allow-security-control'], env).allowSecurityControl).toBe(true);
    expect(messageOf(() => loadConfig(['--frobnicate'], env))).toMatch(/Unknown option --frobnicate/);
    expect(messageOf(() => loadConfig(['--port', 'abc'], env))).toMatch(/--port must be/);
    expect(messageOf(() => loadConfig(['--config'], env))).toMatch(/--config needs a value/);
  });
  it('reads the config file', () => {
    const c = loadConfig(
      ['--config', 'c.json'],
      env,
      file(JSON.stringify({ protected: ['Garage Relay'], numericSteps: { CurrentTemperature: 0.5 }, watches: [{ event: 'sensor.triggered', arguments: { kinds: ['leak'] }, note: 'call me' }] })),
    );
    expect(c.protectedAccessories).toEqual(['Garage Relay']);
    expect(c.numericSteps).toEqual({ CurrentTemperature: 0.5 });
    expect(c.watches).toEqual([{ event: 'sensor.triggered', arguments: { kinds: ['leak'] }, note: 'call me' }]);
  });
  it('reports config file problems with the path and the reason', () => {
    expect(messageOf(() => loadConfig(['--config', 'c.json'], env, file('{nope')))).toMatch(/Could not read config file c\.json/);
    expect(messageOf(() => loadConfig(['--config', 'c.json'], env, file('{"wathces":[]}')))).toMatch(/unknown key "wathces".*Valid keys/);
    expect(messageOf(() => loadConfig(['--config', 'c.json'], env, file('{"watches":[{"event":"door.opened"}]}')))).toMatch(/watches\[0\]: Unknown event type/);
    expect(messageOf(() => loadConfig(['--config', 'c.json'], env, file('{"numericSteps":{"X":0}}')))).toMatch(/positive numbers/);
  });
});
