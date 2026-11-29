import { z } from 'zod';
import { listWatches, unwatchEvent, watchEvent, type ChannelBridge } from '../channel.js';

export const eventArgs = {
  event: z.string().describe('Event type, see list_event_types.'),
  arguments: z.record(z.string(), z.unknown()).optional().describe('Filters, e.g. {"accessory":"Front Door"}.'),
};

export interface WatchToolDef {
  name: string;
  description: string;
  schema: z.ZodObject<z.ZodRawShape>;
  readOnly: boolean;
  run: (channel: ChannelBridge, args: never) => string | Promise<string>;
}

/** The tools that only exist where there is a channel to wake the agent through. */
export const WATCH_TOOL_DEFS: WatchToolDef[] = [
  {
    name: 'watch_event',
    description: 'Be woken later when a home event happens, even if you are idle. Add a note saying what to do then: it comes back with the event.',
    schema: z.object({
      ...eventArgs,
      note: z.string().optional().describe('Your reminder, e.g. "If after 23:00, tell the user the door is open".'),
      once: z.boolean().optional().describe('Remove after the first event.'),
      expiresInMinutes: z.number().positive().max(10080).optional(),
    }),
    readOnly: false,
    run: (channel, args) => watchEvent(channel, args),
  },
  {
    name: 'unwatch_event',
    description: 'Remove a watch.',
    schema: z.object({ id: z.string().describe('E.g. w1.') }),
    readOnly: false,
    run: (channel, args) => unwatchEvent(channel, args),
  },
  {
    name: 'list_watches',
    description: 'Your current watches and their notes.',
    schema: z.object({}),
    readOnly: true,
    run: (channel) => listWatches(channel),
  },
];
