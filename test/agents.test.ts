import { describe, expect, it } from 'vitest';
import { Attribution, Claims } from '../src/agents.js';

describe('Attribution', () => {
  it('attributes the written value on the written characteristic', () => {
    let now = 0;
    const a = new Attribution(10_000, () => now);
    a.record('lamp', 'On', true, 'alice');
    expect(a.causedBy('lamp', 'On', 1)).toBe('alice');
    expect(a.causedBy('lamp', 'On', 0)).toBeUndefined();
    expect(a.causedBy('other', 'On', 1)).toBeUndefined();
  });
  it('follows a target state to its current state, and only for the value that was asked for', () => {
    const a = new Attribution(10_000, () => 0);
    a.record('lock', 'LockTargetState', 0, 'bob');
    expect(a.causedBy('lock', 'LockCurrentState', 1)).toBeUndefined();
    expect(a.causedBy('lock', 'LockCurrentState', 0)).toBe('bob');
    expect(a.causedBy('lock', 'LockCurrentState', 0)).toBeUndefined();
  });
  it('covers a garage door while it is moving and when it arrives', () => {
    const a = new Attribution(60_000, () => 0);
    a.record('garage', 'TargetDoorState', 0, 'bob');
    expect(a.causedBy('garage', 'CurrentDoorState', 2)).toBe('bob');
    expect(a.causedBy('garage', 'CurrentDoorState', 0)).toBe('bob');
    expect(a.causedBy('garage', 'CurrentDoorState', 1)).toBeUndefined();
  });
  it('ignores unrelated characteristics of the same accessory', () => {
    const a = new Attribution(10_000, () => 0);
    a.record('lamp', 'Brightness', 50, 'alice');
    expect(a.causedBy('lamp', 'On', 1)).toBeUndefined();
  });
  it('one agent withdrawing its failed write does not erase another agent\'s record', () => {
    const a = new Attribution(10_000, () => 0);
    const withdrawAlice = a.record('lamp', 'On', 1, 'alice');
    a.record('lamp', 'On', 1, 'bob');
    withdrawAlice();
    expect(a.causedBy('lamp', 'On', 1)).toBe('bob');
  });
  it('withdrawing an earlier write does not erase a later one by the same agent', () => {
    const a = new Attribution(10_000, () => 0);
    const first = a.record('lamp', 'Brightness', 20, 'alice');
    a.record('lamp', 'Brightness', 40, 'alice');
    // The first call fails after the second was made.
    first();
    expect(a.causedBy('lamp', 'Brightness', 40)).toBe('alice');
  });
  it('can be withdrawn', () => {
    const a = new Attribution(10_000, () => 0);
    const withdraw = a.record('lamp', 'On', 1, 'alice');
    withdraw();
    expect(a.causedBy('lamp', 'On', 1)).toBeUndefined();
  });
  it('forgets after the window', () => {
    let now = 0;
    const a = new Attribution(10_000, () => now);
    a.record('lamp', 'On', 1, 'alice');
    now = 10_001;
    expect(a.causedBy('lamp', 'On', 1)).toBeUndefined();
  });
  it('the latest writer wins', () => {
    const a = new Attribution(10_000, () => 0);
    a.record('lamp', 'On', 1, 'alice');
    a.record('lamp', 'On', 0, 'bob');
    expect(a.causedBy('lamp', 'On', 0)).toBe('bob');
  });
});

describe('Claims', () => {
  it('gives an event to the first agent and tells the rest who has it', () => {
    const c = new Claims(() => Date.parse('2026-11-29T12:00:00Z'));
    const first = c.claim('e1', 'alice', 'calling the user');
    expect(first).toEqual({ won: true, claim: { eventId: 'e1', agent: 'alice', at: '2026-11-29T12:00:00.000Z', note: 'calling the user' } });
    const second = c.claim('e1', 'bob', 'me too');
    expect(second.won).toBe(false);
    expect(second.claim).toMatchObject({ agent: 'alice', note: 'calling the user' });
  });
  it('is idempotent for the owner', () => {
    const c = new Claims();
    c.claim('e1', 'alice');
    expect(c.claim('e1', 'alice').won).toBe(true);
    expect(c.size).toBe(1);
  });
  it('keeps the note on one line', () => {
    const c = new Claims();
    expect(c.claim('e1', 'alice', 'a\nb').claim.note).toBe('a b');
  });
  it('prunes claims on events that are gone', () => {
    const c = new Claims();
    c.claim('e1', 'alice');
    c.claim('e2', 'alice');
    c.prune((id) => id === 'e2');
    expect(c.get('e1')).toBeUndefined();
    expect(c.get('e2')).toBeDefined();
  });
});
