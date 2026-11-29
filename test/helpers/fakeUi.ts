import { createServer } from 'node:http';
import { Server as IoServer, type Socket } from 'socket.io';

export interface UiService {
  uniqueId: string;
  type: string;
  serviceName: string;
  values: Record<string, number>;
  serviceCharacteristics: Array<{ type: string; value: number; format: string; canWrite: boolean }>;
}

export const service = (n: number, type: string, name: string, characteristic: string, value: number): UiService => ({
  uniqueId: String(n).repeat(64).slice(0, 64),
  type,
  serviceName: name,
  values: { [characteristic]: value },
  serviceCharacteristics: [{ type: characteristic, value, format: 'uint8', canWrite: false }],
});

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/**
 * A stand-in for the Homebridge UI that speaks its socket protocol exactly as
 * homebridge-config-ui-x 5.30 does (modules/accessories/accessories.service.js):
 * on `get-accessories` it first sends whatever list it had cached, then an
 * announcement followed by a freshly read list; later changes arrive as short
 * lists, and a fresh full list is announced again a few seconds later.
 */
export async function fakeUi(initial: UiService[], opts: { marker?: string | null } = {}) {
  const marker = opts.marker === undefined ? 'hap-accessories-ready-for-control' : opts.marker;
  /**
   * `failRest`: how many of the next reads of the accessory list answer 503, as a busy Homebridge does.
   * `delayRest`: the next read is answered this many milliseconds late, with what was true when it was asked.
   */
  const state = { services: clone(initial), restCalls: 0, failRest: 0, delayRest: 0, clients: [] as Socket[], gets: 0 };
  const http = createServer((req, res) => {
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/api/auth/login') return json(201, { access_token: 't' });
    if (req.url === '/api/accessories/layout') return json(200, []);
    if (req.url === '/api/accessories') {
      state.restCalls++;
      if (state.failRest > 0) {
        state.failRest--;
        return json(503, { message: 'Service Unavailable' });
      }
      if (state.delayRest > 0) {
        const asked = clone(state.services);
        const wait = state.delayRest;
        state.delayRest = 0;
        setTimeout(() => json(200, asked), wait);
        return;
      }
      return json(200, state.services);
    }
    json(404, {});
  });
  const io = new IoServer(http);
  io.of('/accessories').on('connection', (s) => {
    state.clients.push(s);
    s.on('get-accessories', () => state.gets++);
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  const send = (event: string, ...args: unknown[]) => {
    for (const c of state.clients) c.emit(event, ...args);
  };
  return {
    state,
    url: `http://127.0.0.1:${(http.address() as { port: number }).port}`,
    /** The list the UI kept from before this client connected. Sent without any announcement. */
    cached: (list: UiService[]) => send('accessories-data', clone(list)),
    /** A list just read from the accessories, announced the way the UI announces it. */
    fresh: (list: UiService[]) => {
      if (marker) send(marker);
      send('accessories-data', clone(list));
    },
    /** A change, as the UI reports it: a list with only the services that changed. */
    changed: (list: UiService[]) => send('accessories-data', clone(list)),
    announce: (event: string) => send(event),
    /** The live connection breaks, as when the UI restarts. */
    dropClients: () => {
      for (const c of state.clients.splice(0)) c.disconnect(true);
    },
    close: () => io.close(),
  };
}
