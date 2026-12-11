const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');

function harness() {
  const timers = new Map();
  const calls = [];
  const responses = [];
  const cache = new Map();
  let sequence = 0;
  const setTimer = (fn, ms) => { const id = ++sequence; timers.set(id, { fn, ms }); return id; };
  const clearTimer = (id) => timers.delete(id);
  class Base {
    constructor() {
      this.setting = 'evenas'; this.available = true; this.values = []; this.events = []; this.logs = [];
      this.actions = {};
      this.homey = {
        setTimeout: setTimer, clearTimeout: clearTimer,
        geolocation: { getLatitude: () => 58, getLongitude: () => 12 },
        flow: {
          getDeviceTriggerCard: () => ({ trigger: async (device, tokens) => this.events.push(tokens) }),
          getActionCard: (id) => ({ registerRunListener: (fn) => {
            this.actions[id] = fn;
            if (id === 'report-temperature') this.action = fn;
          } }),
        },
      };
    }
    getSetting() { return this.setting; }
    getData() { return { id: 'test-device' }; }
    log(...args) { this.logs.push(args); }
    error(...args) { this.logs.push(args); }
    async setAvailable() { this.available = true; }
    async setUnavailable(message) { this.available = false; this.message = message; }
    async unsetWarning() {}
    async setCapabilityValue(key, value) { this.values.push(value); }
  }
  const https = { get(url, callback) {
    const req = new EventEmitter(); req.destroy = () => { req.destroyed = true; };
    calls.push({ url, req });
    const answer = responses.shift();
    req.respond = (spec) => {
      if (req.destroyed) return;
      if (spec.error) { req.emit('error', new Error(spec.error)); return; }
      const res = new EventEmitter(); res.statusCode = spec.status || 200;
      res.destroy = () => { res.destroyed = true; };
      callback(res);
      if (!res.destroyed) {
        res.emit('data', Buffer.from(spec.body || ''));
        if (spec.aborted) res.emit('aborted');
        else if (!spec.hang && !res.destroyed) res.emit('end');
      }
    };
    if (answer) queueMicrotask(() => req.respond(answer));
    return req;
  } };
  function load(file) {
    const filename = path.resolve(__dirname, '../.homeybuild', file);
    if (cache.has(filename)) return cache.get(filename).exports;
    const module = { exports: {} }; cache.set(filename, module);
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
      module, exports: module.exports, Buffer, URL, setTimeout: setTimer, clearTimeout: clearTimer,
      require(id) {
        if (id === 'homey') return { App: Base, Device: Base, Driver: Base, env: {} };
        if (id === 'https') return https;
        if (id.startsWith('.')) return load(path.relative(path.resolve(__dirname, '../.homeybuild'), path.resolve(path.dirname(filename), id + '.js')));
        return require(id);
      },
    }, { filename });
    return module.exports;
  }
  const json = (stations = [{ id: 'evenas', title: 'Evenås', temp: '12.3' }], client = 'unsigned') => ({
    body: JSON.stringify({ title: 'Temperatur.nu API 1.20', client, stations }),
  });
  return { timers, calls, responses, load, json, Device: load('drivers/temperature/device.js'), Driver: load('drivers/temperature/driver.js'), App: load('app.js'), api: load('lib/api.js') };
}

test('outage marks unavailable, successful retry restores availability and updates before trigger', async () => {
  const h = harness(); const d = new h.Device();
  h.responses.push({ error: 'offline' }); await d.onInit(); assert.equal(d.available, false);
  h.responses.push(h.json()); await d.fetchTemperature();
  assert.equal(d.available, true); assert.equal(d.values[0], 12.3); assert.equal(d.events.length, 1);
  assert.equal(h.timers.size, 1);
});

for (const [label, answer] of [
  ['empty stations', () => ({ body: '{"title":"Temperatur.nu API 1.20","client":"unsigned","stations":[]}' })],
  ['invalid JSON', () => ({ body: '<html>bad</html>' })],
  ['null station', h => h.json([null])],
  ['wrong station', h => h.json([{ id: 'wrong', title: 'Wrong', temp: '12' }])],
  ['blocked client', h => h.json(undefined, 'blocked')],
  ['stale temperature', h => h.json([{ id: 'evenas', title: 'Evenås', temp: 'N/A' }])],
  ['HTTP failure', () => ({ status: 503 })],
]) test(label + ' is handled without triggering a flow', async () => {
  const h = harness(); const d = new h.Device(); h.responses.push(answer(h)); await d.onInit();
  assert.equal(d.available, false); assert.equal(d.events.length, 0); assert.equal(h.timers.size, 1);
});

test('missing station does not make a network request', async () => {
  const h = harness(); const d = new h.Device(); d.setting = null; await d.onInit();
  assert.equal(d.available, false); assert.equal(h.calls.length, 0);
});

test('strict numeric validation rejects malformed, missing and nonfinite readings', () => {
  const h = harness();
  for (const value of ['12junk', '', ' ', 'Infinity', Infinity, NaN, null, undefined, [], true, '12,3']) assert.throws(() => h.api.temperatureValue(value));
  assert.equal(h.api.temperatureValue('-12.3'), -12.3); assert.equal(h.api.temperatureValue(0), 0);
});

test('concurrent refreshes share a request and deletion cancels it without updates or new timers', async () => {
  const h = harness(); const d = new h.Device(); const first = d.onInit(); const second = d.fetchTemperature();
  assert.equal(h.calls.length, 1); await d.onDeleted(); await Promise.all([first, second]);
  assert.equal(h.calls[0].req.destroyed, true); assert.equal(d.events.length, 0); assert.equal(h.timers.size, 0);
  assert.equal(await d.fetchTemperature(), false);
});

test('uninitialization clears pending polling', async () => {
  const h = harness(); const d = new h.Device(); h.responses.push(h.json()); await d.onInit(); await d.onUninit();
  assert.equal(h.timers.size, 0);
});

test('the next scheduled poll runs after five minutes and schedules exactly one successor', async () => {
  const h = harness(); const d = new h.Device(); h.responses.push(h.json()); await d.onInit();
  const [timerId, timer] = [...h.timers.entries()][0];
  assert.equal(timer.ms, 300000); h.timers.delete(timerId);
  h.responses.push(h.json([{ id: 'evenas', title: 'Evenås', temp: '13.1' }]));
  timer.fn(); await d.inFlight; await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(d.values, [12.3, 13.1]); assert.equal(d.events.length, 2);
  assert.equal(h.timers.size, 1);
});

test('station change cancels old request and fetches the supplied new setting', async () => {
  const h = harness(); const d = new h.Device(); const initial = d.onInit();
  h.responses.push(h.json([{ id: 'hogenorum', title: 'Högenorum', temp: '8.1' }]));
  await d.onSettings({ newSettings: { stationid: ' HOGENORUM ' }, changedKeys: ['stationid'] }); await initial;
  assert.equal(h.calls.length, 2); assert.equal(h.calls[0].req.destroyed, true);
  assert.equal(h.calls[1].url.searchParams.get('p'), 'hogenorum'); assert.deepEqual(d.values, [8.1]);
  assert.equal(h.timers.size, 1);
  await assert.rejects(d.onSettings({ newSettings: { stationid: '' }, changedKeys: ['stationid'] }));
});

test('failed capability write never fires the update trigger', async () => {
  const h = harness(); const d = new h.Device(); d.setCapabilityValue = async () => { throw Error('write failed'); };
  h.responses.push(h.json()); await d.onInit(); assert.equal(d.events.length, 0); assert.equal(d.available, false);
});

test('update trigger waits until the capability write has completed', async () => {
  const h = harness(); const d = new h.Device(); let finishWrite;
  d.setCapabilityValue = () => new Promise(resolve => { finishWrite = resolve; });
  h.responses.push(h.json()); const update = d.onInit();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof finishWrite, 'function'); assert.equal(d.events.length, 0);
  finishWrite(); await update; assert.equal(d.events.length, 1);
});

test('signed API responses accepted and signatures cover the exact encoded URL', async () => {
  const h = harness(); h.responses.push(h.json(undefined, 'signed'));
  await h.api.getStations({ p: 'evenas' }, { clientId: 'test@example.com', clientKey: 'dummy' });
  const url = h.calls[0].url; const signature = url.searchParams.get('sign'); url.searchParams.delete('sign');
  assert.equal(signature, createHash('md5').update(url.host + url.pathname + url.search + '+dummy').digest('hex'));
  assert.equal(url.protocol, 'https:');
});

test('pairing network and malformed response failures fall back to a usable station', async () => {
  const h = harness(); const d = new h.Driver(); h.responses.push({ error: 'offline' });
  const station = await d.getNearestStation(); assert.equal(station.stationId, 'hogenorum');
  h.responses.push(h.json([])); assert.equal((await d.getNearestStation()).stationId, 'hogenorum');
});

test('report action waits for confirmation, redacts secrets, and rejects service errors', async () => {
  const h = harness(); const app = new h.App(); await app.onInit(); let done = false;
  const action = app.action({ hash: 'secret123', temperature: 12 }).then(value => { done = true; return value; });
  await Promise.resolve(); assert.equal(done, false);
  h.calls[0].req.respond({ body: 'ok\n' }); assert.equal(await action, true);
  assert.equal(JSON.stringify(app.logs).includes('secret123'), false);
  h.responses.push({ body: 'not accepted' }); await assert.rejects(app.action({ hash: 'secret123', temperature: 12 }), /rejected/);
  h.responses.push({ status: 500 }); await assert.rejects(app.action({ hash: 'secret123', temperature: 12 }), /HTTP 500/);
  h.responses.push({ error: 'secret123' }); await assert.rejects(app.action({ hash: 'secret123', temperature: 12 }), /^Error: Could not reach/);
});

test('requests have an absolute timeout and size bound and reject interrupted bodies and redirects', async () => {
  const h = harness(); const pending = h.api.requestText(new URL('https://example.com'));
  const timeout = [...h.timers.values()].find(t => t.ms === 15000); timeout.fn(); await assert.rejects(pending, /timed out/);
  assert.equal(h.calls[0].req.destroyed, true);
  for (const answer of [{ body: 'x'.repeat(256 * 1024 + 1) }, { body: 'ok', aborted: true }, { status: 302 }]) {
    h.responses.push(answer); await assert.rejects(h.api.requestText(new URL('https://example.com')));
  }
  assert.equal(h.timers.size, 0);
});

for (const [id, extra, expected] of [
  ['report-temperature', {}, null],
  ['report-temperature-battery', { battery: 0 }, '0'],
  ['report-temperature-battery', { battery: 100 }, '100'],
  ['report-temperature-battery', { battery: 87 }, '87'],
  ['report-temperature-mains', {}, 'nat'],
  ['report-temperature-voltage', { voltage: 5.02 }, '5.02v'],
  ['report-temperature-voltage', { voltage: 0 }, '0v'],
]) test(`${id} reports ${expected} and waits for service acknowledgement`, async () => {
  const h = harness(); const app = new h.App(); await app.onInit(); let finished = false;
  const result = app.actions[id]({ hash: ' secret123 ', temperature: -3.5, ...extra }).then(value => { finished = true; return value; });
  await Promise.resolve(); assert.equal(finished, false);
  assert.equal(h.calls.length, 1);
  const url = h.calls[0].url;
  assert.equal(url.origin + url.pathname, 'https://www.temperatur.nu/rapportera.php');
  assert.equal(url.searchParams.get('hash'), 'secret123');
  assert.equal(url.searchParams.get('t'), '-3.5');
  assert.equal(url.searchParams.get('via'), 'homey');
  assert.equal(url.searchParams.get('b'), expected);
  assert.equal([...url.searchParams].length, expected === null ? 3 : 4);
  h.calls[0].req.respond({ body: 'ok! (-3.5)' });
  assert.equal(await result, true);
  assert.equal(h.timers.size, 0);
  assert.equal(JSON.stringify(app.logs).includes('secret123'), false);
});

for (const type of ['battery', 'voltage']) {
  test(`${type} rejects missing, malformed and invalid tags without sending a report`, async () => {
    const h = harness(); const app = new h.App(); await app.onInit();
    const invalid = [undefined, null, '', ' ', '5.02', '5.02v', 'nat', true, [], {}, NaN, Infinity, -Infinity, -1];
    if (type === 'battery') invalid.push(100.01, 101);
    for (const value of invalid) {
      await assert.rejects(app.actions['report-temperature-' + type]({ hash: 'secret123', temperature: 12, [type]: value }));
    }
    assert.equal(h.calls.length, 0);
  });
}

for (const [id, extra] of [
  ['report-temperature', {}],
  ['report-temperature-battery', { battery: 50 }],
  ['report-temperature-mains', {}],
  ['report-temperature-voltage', { voltage: 3.3 }],
]) test(`${id} preserves validation, rejection and timeout handling`, async () => {
  const h = harness(); const app = new h.App(); await app.onInit(); const run = app.actions[id];
  await assert.rejects(run({ hash: '', temperature: 12, ...extra }));
  await assert.rejects(run({ hash: 'secret123', temperature: -51, ...extra }));
  await assert.rejects(run({ hash: 'secret123', temperature: NaN, ...extra }));
  assert.equal(h.calls.length, 0);
  for (const response of [{ body: 'invalid hash secret123' }, { status: 500 }, { error: 'secret123' }]) {
    h.responses.push(response);
    await assert.rejects(run({ hash: 'secret123', temperature: 12, ...extra }), error => !error.message.includes('secret123'));
  }
  const pending = run({ hash: 'secret123', temperature: 12, ...extra });
  [...h.timers.values()].find(timer => timer.ms === 15000).fn();
  await assert.rejects(pending, /timed out/);
  assert.equal(h.calls.length, 4); // no automatic retries
  assert.equal(h.timers.size, 0);
});

test('all declared reporting cards have listeners and localized numeric tag fields', async () => {
  const h = harness(); const app = new h.App(); await app.onInit();
  const dir = path.resolve(__dirname, '../.homeycompose/flow/actions');
  const cards = fs.readdirSync(dir).filter(name => name.endsWith('.json')).map(name => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
  assert.deepEqual(cards.map(card => card.id).sort(), Object.keys(app.actions).sort());
  for (const card of cards) {
    assert.ok(card.title.en && card.title.sv);
    for (const locale of ['en', 'sv']) {
      const referenced = [...card.titleFormatted[locale].matchAll(/\[\[(\w+)\]\]/g)].map(match => match[1]).sort();
      assert.deepEqual(referenced, card.args.map(arg => arg.name).sort());
    }
    for (const arg of card.args.filter(arg => ['battery', 'voltage'].includes(arg.name))) {
      assert.equal(arg.type, 'number'); assert.equal(arg.min, 0);
      if (arg.name === 'battery') assert.equal(arg.max, 100);
    }
  }
  const original = cards.find(card => card.id === 'report-temperature');
  assert.deepEqual(original.args.map(arg => arg.name), ['hash', 'temperature']);
});
