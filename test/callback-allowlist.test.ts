import { describe, expect, it } from 'vitest';
import { ERR, EventsError } from '../src/catalog.js';
import { assertCallbackHostAllowed, parseAllowedCallbackHosts } from '../src/callback-allowlist.js';

const code = (fn: () => void): number | undefined => {
  try {
    fn();
  } catch (e) {
    return (e as EventsError).code;
  }
  return undefined;
};

describe('parseAllowedCallbackHosts', () => {
  it('returns no allowlist when unset or blank', () => {
    expect(parseAllowedCallbackHosts(undefined)).toEqual([]);
    expect(parseAllowedCallbackHosts('')).toEqual([]);
    expect(parseAllowedCallbackHosts(' , ,')).toEqual([]);
  });

  it('splits, trims and lowercases the list', () => {
    expect(parseAllowedCallbackHosts(' Hooks.Example.com , chat.openai.com,,')).toEqual(['hooks.example.com', 'chat.openai.com']);
  });
});

describe('assertCallbackHostAllowed', () => {
  const allowed = ['hooks.example.com', 'chat.openai.com'];

  it('accepts a host on the allowlist', () => {
    expect(() => assertCallbackHostAllowed(new URL('https://hooks.example.com/abc'), allowed)).not.toThrow();
    expect(() => assertCallbackHostAllowed(new URL('https://CHAT.openai.com/x'), allowed)).not.toThrow();
  });

  it('rejects a host that is not on the allowlist', () => {
    expect(code(() => assertCallbackHostAllowed(new URL('https://evil.example.net/abc'), allowed))).toBe(ERR.InvalidParams);
  });

  it('rejects a host that only contains an allowed host as a suffix or prefix', () => {
    expect(code(() => assertCallbackHostAllowed(new URL('https://hooks.example.com.evil.net/'), allowed))).toBe(ERR.InvalidParams);
    expect(code(() => assertCallbackHostAllowed(new URL('https://evilhooks.example.com/'), allowed))).toBe(ERR.InvalidParams);
  });

  it('does nothing when no allowlist is configured, leaving the public-address checks in charge', () => {
    expect(code(() => assertCallbackHostAllowed(new URL('https://anywhere.example.net/'), []))).toBeUndefined();
  });
});
