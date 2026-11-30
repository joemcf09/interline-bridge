// The Bridge end to end: staff add members, PAC hands pieces over at Anchorage, PRA sees them, claims and delivers
// them, PAC sees them delivered. Runs the real Worker against a real SQLite database built from schema.sql.
//   node tests/bridge.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const { default: worker } = await import('data:text/javascript;base64,' + Buffer.from(read('../src/worker.js')).toString('base64'));

function d1(db) {
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
  });
  return { prepare: (sql) => stmt(sql) };
}

const db = new DatabaseSync(':memory:');
db.exec(read('../schema.sql'));
const env = { DB: d1(db), ADMIN_KEY: 'bridge-staff-key-123' };
async function call(method, path, body, headers = {}) {
  const r = await worker.fetch(new Request('https://bridge.test' + path, {
    method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, headers: r.headers };
}
const as = (key) => ({
  get: (p) => call('GET', p, undefined, { authorization: 'Bearer ' + key }),
  post: (p, b) => call('POST', p, b ?? {}, { authorization: 'Bearer ' + key }),
});
const ADMIN = { 'x-admin-key': 'bridge-staff-key-123' };

// ------------------------------------------------ staff add the first two members
assert.equal((await call('POST', '/api/admin/members', { code: 'PAC', name: 'x' })).status, 403, 'no admin key, no members');
assert.equal((await call('POST', '/api/admin/members', { code: 'PAC', name: 'x' }, { 'x-admin-key': 'nope' })).status, 403);
const pacR = await call('POST', '/api/admin/members', { code: 'pac', name: 'Pagani Air Cargo', site: 'https://pac-va.com' }, ADMIN);
assert.equal(pacR.status, 201); assert.equal(pacR.data.code, 'PAC'); assert.match(pacR.data.key, /^ib_pac_/);
const praR = await call('POST', '/api/admin/members', { code: 'PRA', name: 'Pagani Remote Aviation' }, ADMIN);
assert.equal((await call('POST', '/api/admin/members', { code: 'PRA', name: 'again' }, ADMIN)).status, 409, 'no duplicate members');
assert.ok(!JSON.stringify(db.prepare('SELECT * FROM members').all()).includes(pacR.data.key), 'keys are never stored, only hashes');
const PAC = as(pacR.data.key), PRA = as(praR.data.key);
assert.equal((await as('ib_pac_wrong').get('/api/v1/me')).status, 401);
assert.equal((await call('GET', '/api/v1/me')).status, 401, 'no key, no API');
assert.equal((await PAC.get('/api/v1/me')).data.member.code, 'PAC');

// ------------------------------------------------ PAC hands two pieces over at Anchorage
const pieces = [
  { ref: 'PRA-48213-1', gateway: 'panc', dest: 'pamc', dest_name: 'McGrath', description: 'Vaccines, insulated shipper', lb: 35, pcs: 1,
    shc: ['PIL', 'col', 'BAD!'], shipper: 'Pharmaceutical wholesaler, Memphis', consignee: 'McGrath clinic', note: 'Must stay 2-8 °C.',
    arrived_flight: 'PAC1407' },
  { ref: 'PRA-48213-2', gateway: 'PANC', dest: 'PASW', description: 'School science lab kits', lb: 180, pcs: 3, arrived_flight: 'PAC1407' },
  { ref: 'bad ref!', gateway: 'PANC', dest: 'PAMC', description: 'x' },
  { ref: 'PRA-48213-3', gateway: 'PANC', dest: 'PANC', description: 'Going nowhere' },
];
let r = await PAC.post('/api/v1/shipments', { shipments: pieces });
assert.equal(r.status, 200);
assert.deepEqual(r.data.accepted, ['PAC-PRA-48213-1', 'PAC-PRA-48213-2']);
assert.equal(r.data.rejected.length, 2, 'bad refs and pieces already at their destination are refused');
r = await PAC.post('/api/v1/shipments', { shipments: pieces.slice(0, 2) });
assert.deepEqual(r.data.accepted, [], 'handing the same pieces over again does not duplicate them');
assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shipments').get().n, 2);
const vac = db.prepare("SELECT * FROM shipments WHERE id='PAC-PRA-48213-1'").get();
assert.equal(vac.gateway, 'PANC'); assert.equal(vac.dest, 'PAMC'); assert.equal(vac.shc, '["PIL","COL"]', 'handling codes are cleaned');
assert.equal((await PAC.post('/api/v1/shipments', { shipments: Array(51).fill(pieces[1]) })).status, 400, 'batches are capped');
assert.equal((await PAC.post('/api/v1/shipments', { nope: 1 })).status, 400);

// ------------------------------------------------ PRA sees them; PAC doesn't see its own
let w = await PRA.get('/api/v1/shipments/waiting?gateway=PANC');
assert.equal(w.data.shipments.length, 2); assert.deepEqual(w.data.shipments[0].shc, ['PIL', 'COL']);
assert.equal((await PRA.get('/api/v1/shipments/waiting?gateway=LGAV')).data.shipments.length, 0, 'filtered by gateway');
assert.equal((await PAC.get('/api/v1/shipments/waiting')).data.shipments.length, 0, "a member never sees its own pieces as waiting");

// ------------------------------------------------ claim, release, deliver
assert.equal((await PAC.post('/api/v1/shipments/PAC-PRA-48213-1/claim')).status, 409, "PAC can't fly its own piece onward");
r = await PRA.post('/api/v1/shipments/PAC-PRA-48213-1/claim', { pilot: 'PRA0002', flight: 'PRA112' });
assert.equal(r.status, 200); assert.equal(r.data.shipment.status, 'claimed'); assert.equal(r.data.shipment.carrier_va, 'PRA');
assert.equal((await PRA.get('/api/v1/shipments/carrying')).data.shipments.length, 1);
assert.equal((await PRA.get('/api/v1/shipments/waiting')).data.shipments.length, 1, 'a claimed piece leaves the waiting list');
r = await PRA.post('/api/v1/shipments/PAC-PRA-48213-1/release');
assert.equal(r.data.shipment.status, 'waiting'); assert.equal(r.data.shipment.carrier_va, '');
await PRA.post('/api/v1/shipments/PAC-PRA-48213-1/claim', { pilot: 'PRA0002', flight: 'PRA112' });
r = await PRA.post('/api/v1/shipments/PAC-PRA-48213-1/deliver', {});
assert.equal(r.data.shipment.status, 'delivered'); assert.equal(r.data.shipment.carrier_flight, 'PRA112', 'keeps the claim details');
assert.deepEqual(r.data.history.map((h) => h.kind), ['handed', 'claimed', 'released', 'claimed', 'delivered']);
r = await PRA.post('/api/v1/shipments/PAC-PRA-48213-2/deliver', { pilot: 'PRA0003', flight: 'PRA118' });
assert.equal(r.data.shipment.status, 'delivered', 'delivering an unclaimed piece claims it on the way');
assert.equal((await PRA.post('/api/v1/shipments/PAC-PRA-48213-2/deliver')).status, 200, 'delivering twice is harmless');
assert.equal((await PRA.post('/api/v1/shipments/PAC-NOPE/claim')).status, 404);

// ------------------------------------------------ a third member can't take what PRA holds
const herR = await call('POST', '/api/admin/members', { code: 'HER', name: 'Heritage' }, ADMIN);
const HER = as(herR.data.key);
await PAC.post('/api/v1/shipments', { shipments: [{ ref: 'X-1', gateway: 'PANC', dest: 'PAKN', description: 'Marine diesel injectors' }] });
await PRA.post('/api/v1/shipments/PAC-X-1/claim');
assert.equal((await HER.post('/api/v1/shipments/PAC-X-1/claim')).status, 409);
assert.equal((await HER.post('/api/v1/shipments/PAC-X-1/deliver')).status, 409);
assert.equal((await HER.post('/api/v1/shipments/PAC-X-1/release')).status, 409);
assert.equal((await HER.post('/api/v1/shipments/PAC-PRA-48213-1/deliver')).status, 409, 'nor something already delivered');

// ------------------------------------------------ PAC sees what happened to its freight
const s = await PAC.get('/api/v1/shipments/sent');
const byId = Object.fromEntries(s.data.shipments.map((x) => [x.id, x]));
assert.equal(byId['PAC-PRA-48213-1'].status, 'delivered'); assert.equal(byId['PAC-X-1'].status, 'claimed');
r = await PAC.post('/api/v1/shipments', { shipments: [{ ...pieces[0], description: 'changed after delivery' }] });
assert.deepEqual(r.data.unchanged, ['PAC-PRA-48213-1']);
assert.equal(db.prepare("SELECT description FROM shipments WHERE id='PAC-PRA-48213-1'").get().description, 'Vaccines, insulated shipper',
  'a piece on its way or delivered is not rewritten');

// ------------------------------------------------ old pieces drop off; the public board shows no pilots
db.prepare("INSERT INTO shipments (id, from_va, ref, gateway, dest, description, handed_at, status, updated) VALUES ('PAC-OLD','PAC','OLD','PANC','PAMC','Old','2020-01-01T00:00:00Z','waiting','2020-01-01T00:00:00Z')").run();
assert.ok(!(await PRA.get('/api/v1/shipments/waiting')).data.shipments.some((x) => x.id === 'PAC-OLD'), 'a month-old piece is off the list');
const b = await call('GET', '/api/public/board');
assert.equal(b.status, 200); assert.equal(b.headers.get('access-control-allow-origin'), '*');
assert.equal(b.data.counts.delivered, 2); assert.equal(b.data.members.length, 3);
assert.ok(!JSON.stringify(b.data).includes('PRA0002') && !JSON.stringify(b.data).includes('carrier_pilot'), 'no pilot ids in public');

// ------------------------------------------------ staff rotate and switch off keys
const rot = await call('POST', '/api/admin/members/rotate', { code: 'HER' }, ADMIN);
assert.equal((await HER.get('/api/v1/me')).status, 401, 'the old key stops working');
assert.equal((await as(rot.data.key).get('/api/v1/me')).status, 200);
await call('POST', '/api/admin/members/active', { code: 'HER', active: false }, ADMIN);
assert.equal((await as(rot.data.key).get('/api/v1/me')).status, 401, 'a switched-off member is locked out');
assert.equal((await call('GET', '/api/admin/members', undefined, ADMIN)).data.members.length, 3);
assert.equal((await call('POST', '/api/admin/members', { code: 'X', name: 'too short' }, ADMIN)).status, 400);
assert.equal((await call('GET', '/api/nope')).status, 404);
assert.equal((await call('GET', '/api/ping')).data.ok, true);

// ------------------------------------------------ Discord-style webhooks (Nexus "Discord alerts")
const arcR = await call('POST', '/api/admin/members', { code: 'ARC', name: 'Arctic Air', site: 'https://flyarcticair.com' }, ADMIN);
const ARC = as(arcR.data.key);
assert.equal((await call('POST', '/api/admin/members/hook', { code: 'ARC' })).status, 403, 'hooks are staff-issued');
const hk = await call('POST', '/api/admin/members/hook', { code: 'ARC' }, ADMIN);
assert.equal(hk.status, 201); assert.match(hk.data.url, /^https:\/\/bridge\.test\/api\/webhooks\/ARC\/[A-Za-z0-9_-]{16,64}$/);
assert.equal(hk.data.auto, false, 'automatic delivery starts off');
assert.equal((await call('POST', '/api/admin/members/hook', { code: 'ARC' }, ADMIN)).data.url, undefined, 'the address is shown once');
assert.ok(!JSON.stringify(db.prepare('SELECT * FROM members').all()).includes(hk.data.url.split('/').pop()), 'hook tokens are stored hashed');
const hookPath = new URL(hk.data.url).pathname;
const hookPost = (msg, q = '') => call('POST', hookPath + q, msg);

// PAC leaves a piece at Anchorage for Yakutat; Arctic Air claims it
await PAC.post('/api/v1/shipments', { shipments: [{ ref: 'ARC-1', gateway: 'PANC', dest: 'PAYA', description: 'Outboard motor parts', lb: 220 }] });
await ARC.post('/api/v1/shipments/PAC-ARC-1/claim', { pilot: 'ARC0001' });

let h = await hookPost({ username: 'Nexus', content: 'Send Event Test' });
assert.equal(h.status, 204, 'answers like Discord');
assert.equal((await hookPost({ content: 'test' }, '?wait=true')).status, 200, 'and with ?wait=true returns a message');
assert.equal((await call('POST', hookPath.replace(/\/[^/]+$/, '/wrongwrongwrongwrong'), { content: 'x' })).status, 404, 'a wrong token is refused');
assert.equal((await call('POST', hookPath, 'not json')).status, 400);

// a Nexus-style embed: labelled fields
const landed = { username: 'Arctic Air', embeds: [{ title: 'ACARS Landed', description: '**ARC412** has landed',
  fields: [{ name: 'Flight', value: 'ARC412' }, { name: 'Departure', value: 'PANC - Anchorage' }, { name: 'Arrival', value: 'PAYA - Yakutat' }] }] };
h = await hookPost(landed);
let ev = (await call('GET', '/api/admin/hooks?code=ARC', undefined, ADMIN)).data.events[0];
assert.deepEqual([ev.kind, ev.flight, ev.dep, ev.arr], ['landed', 'ARC412', 'PANC', 'PAYA'], JSON.stringify(ev));
assert.deepEqual(ev.matches, ['PAC-ARC-1']); assert.deepEqual(ev.delivered, [], 'automatic delivery off: a match only');
assert.equal(db.prepare("SELECT status FROM shipments WHERE id='PAC-ARC-1'").get().status, 'claimed');

// a route written in the text, no fields
await hookPost({ embeds: [{ title: 'Flight landed', description: 'ARC77 PANC → PAYA, -142 fpm' }] });
ev = (await call('GET', '/api/admin/hooks?code=ARC', undefined, ADMIN)).data.events[0];
assert.deepEqual([ev.kind, ev.dep, ev.arr], ['landed', 'PANC', 'PAYA'], JSON.stringify(ev));
await hookPost({ embeds: [{ title: 'ACARS Flight Started', fields: [{ name: 'Departure', value: 'PANC' }, { name: 'Arrival', value: 'PAYA' }] }] });
ev = (await call('GET', '/api/admin/hooks?code=ARC', undefined, ADMIN)).data.events[0];
assert.equal(ev.kind, 'started'); assert.deepEqual(ev.matches, [], 'a start never delivers');

// staff switch on automatic delivery: the next landing delivers
assert.equal((await call('POST', '/api/admin/members/hook', { code: 'ARC', auto: true }, ADMIN)).data.auto, true);
await hookPost(landed);
ev = (await call('GET', '/api/admin/hooks?code=ARC', undefined, ADMIN)).data.events[0];
assert.deepEqual(ev.delivered, ['PAC-ARC-1']);
const del = (await PAC.get('/api/v1/shipments/PAC-ARC-1')).data;
assert.equal(del.shipment.status, 'delivered'); assert.equal(del.shipment.carrier_flight, 'ARC412');
assert.match(del.history.at(-1).detail, /ARC412 landed PAYA \(webhook\)/);
await hookPost(landed);
assert.deepEqual((await call('GET', '/api/admin/hooks?code=ARC', undefined, ADMIN)).data.events[0].delivered, [], 'delivered once only');

// multipart, as Discord clients send with files
const fd = new FormData(); fd.append('payload_json', JSON.stringify({ content: 'ARC9 landed PANC-PAYA' }));
const mp = await worker.fetch(new Request('https://bridge.test' + hookPath, { method: 'POST', body: fd }), env);
assert.equal(mp.status, 204);
assert.equal((await call('GET', '/api/admin/hooks?code=ARC', undefined, ADMIN)).data.events[0].arr, 'PAYA');

// a new address replaces the old one
const hk2 = await call('POST', '/api/admin/members/hook', { code: 'ARC', new: true }, ADMIN);
assert.equal((await hookPost({ content: 'x' })).status, 404, 'the old address stops working');
assert.equal((await call('POST', new URL(hk2.data.url).pathname, { content: 'x' })).status, 204);

console.log('Interline Bridge tests passed.');
