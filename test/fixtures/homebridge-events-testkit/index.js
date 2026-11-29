// Test-only Homebridge platform: fake accessories that can be changed over local HTTP.
// GET http://127.0.0.1:<controlPort>/?name=<accessory name>&value=<json>
const http = require('node:http');

module.exports = (api) => {
  api.registerPlatform('EventsTestkit', class {
    constructor(log, config) {
      const { Service: S, Characteristic: C } = api.hap;
      this.cached = new Map();
      this.chars = {};
      const defs = [
        ['Front Door', S.ContactSensor, C.ContactSensorState, 0],
        ['Hall Motion', S.MotionSensor, C.MotionDetected, false],
        ['Desk Lamp', S.Switch, C.On, false],
        ['Living Temp', S.TemperatureSensor, C.CurrentTemperature, 21],
        ['Kitchen Leak', S.LeakSensor, C.LeakDetected, 0],
        ['Garage Relay', S.Switch, C.On, false],
      ];
      const accessory = (name) => {
        const uuid = api.hap.uuid.generate('testkit:' + name);
        let acc = this.cached.get(uuid);
        if (!acc) {
          acc = new api.platformAccessory(name, uuid);
          api.registerPlatformAccessories('homebridge-events-testkit', 'EventsTestkit', [acc]);
        }
        return acc;
      };
      api.on('didFinishLaunching', () => {
        for (const [name, svc, chr, initial] of defs) {
          const acc = accessory(name);
          const c = (acc.getService(svc) || acc.addService(svc, name)).getCharacteristic(chr);
          c.updateValue(initial);
          this.chars[name] = c;
        }
        const lock = accessory('Back Lock');
        const ls = lock.getService(S.LockMechanism) || lock.addService(S.LockMechanism, 'Back Lock');
        const cur = ls.getCharacteristic(C.LockCurrentState);
        const tgt = ls.getCharacteristic(C.LockTargetState);
        cur.updateValue(1);
        tgt.updateValue(1);
        tgt.onSet((v) => { setTimeout(() => cur.updateValue(v), 50); });
        this.chars['Back Lock'] = cur;
        http.createServer((req, res) => {
          const u = new URL(req.url, 'http://x');
          const c = this.chars[u.searchParams.get('name')];
          if (!c) { res.statusCode = 404; return res.end('unknown accessory'); }
          c.updateValue(JSON.parse(u.searchParams.get('value')));
          res.end('ok');
        }).listen(config.controlPort || 18599, '127.0.0.1');
        log.info('testkit ready');
      });
    }

    configureAccessory(acc) { this.cached.set(acc.UUID, acc); }
  });
};
