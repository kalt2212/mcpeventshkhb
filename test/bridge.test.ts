import { describe, expect, it } from 'vitest';
import { redact } from '../src/bridge.js';

describe('redact', () => {
  it('never shows the path, where a URL credential would be', () => {
    expect(redact('https://casa.example.com/mcp/super-secret-credential-0123456789')).toBe('https://casa.example.com');
    expect(redact('http://127.0.0.1:8765/mcp')).toBe('http://127.0.0.1:8765');
    expect(redact('not a url')).toBe('the configured URL');
  });
});
