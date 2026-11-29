import { z } from 'zod';
import { listWatches, unwatchEvent, watchEvent, type ChannelBridge } from '../channel.js';

export const eventArgs = {
  event: z.string().describe('Event type: sensor.triggered, sensor.cleared, security.changed, state.held or accessory.changed.'),
  arguments: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Filters for that event type, e.g. {"kinds":["contact"],"accessory":"Front Door"}. See list_event_types.'),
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
    description:
      'Ask to be woken when a home event happens. The event arrives later as a channel message, even if you are idle. Always add a note saying what you intend to do when it fires: it is shown to you with the event.',
    schema: z.object({
      ...eventArgs,
      note: z.string().optional().describe('Your reminder of why you are watching and what to do, e.g. "If this is after 23:00, tell the user the door is open".'),
      once: z.boolean().optional().describe('Remove the watch after the first event.'),
      expiresInMinutes: z.number().positive().max(10080).optional().describe('Remove the watch after this long.'),
    }),
    readOnly: false,
    run: (channel, args) => watchEvent(channel, args),
  },
  {
    name: 'unwatch_event',
    description: 'Remove a watch by id.',
    schema: z.object({ id: z.string().describe('Watch id from watch_event or list_watches, e.g. w1.') }),
    readOnly: false,
    run: (channel, args) => unwatchEvent(channel, args),
  },
  {
    name: 'list_watches',
    description: 'List the current watches with their notes.',
    schema: z.object({}),
    readOnly: true,
    run: (channel) => listWatches(channel),
  },
];
