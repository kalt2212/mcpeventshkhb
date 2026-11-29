import { describe, expect, it } from 'vitest';
import { Hub } from '../src/hub.js';
import { fakeAccessory, FakeSource } from './helpers/fakeSource.js';

describe('audit trail of what agents change', () => {
  const setup = () => {
    const source = new FakeSource();
    source.add(fakeAccessory('Desk Lamp', 'Lightbulb', 'On', 0, { format: 'bool', canWrite: true }));
    source.add(fakeAccessory('Back Lock', 'LockMechanism', 'LockTargetState', 1, { format: 'uint8', canWrite: true }));
    const lines: string[] = [];
    const hub = new Hub({ source, logger: (m) => lines.push(m) });
    return { hub, lines };
  };

  it('records who changed what', async () => {
    const { hub, lines } = setup();
    await hub.setAccessory({ name: 'salon', role: 'control' }, 'desk lamp', 'On', true);
    expect(lines).toEqual(['audit: agent "salon" set "Desk Lamp" On=true']);
  });

  it('records an attempt that was refused for lack of permission', async () => {
    const { hub, lines } = setup();
    await expect(hub.setAccessory({ name: 'salon', role: 'control' }, 'Back Lock', 'LockTargetState', 0)).rejects.toThrow(/protected device/);
    await expect(hub.setAccessory({ name: 'informes', role: 'read' }, 'Desk Lamp', 'On', true)).rejects.toThrow(/read-only/);
    expect(lines).toEqual(['audit: REFUSED agent "salon" (control) setting "Back Lock" LockTargetState=0', 'audit: REFUSED agent "informes" (read) setting "Desk Lamp" On=true']);
  });

  it('does not record a request that was simply wrong, and cannot be made to forge a line', async () => {
    const { hub, lines } = setup();
    await expect(hub.setAccessory({ name: 'salon', role: 'control' }, 'Nothing', 'On', true)).rejects.toThrow(/No accessory/);
    expect(lines).toEqual([]);
    await expect(hub.setAccessory({ name: 'informes', role: 'read' }, 'Desk Lamp\naudit: agent "owner" set "Back Lock"', 'On\n', 'x\ny')).rejects.toThrow();
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/\n/);
  });
});
