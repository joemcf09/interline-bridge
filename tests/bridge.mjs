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
let car = (await PRA.get('/api/v1/shipments/carrying')).data;
assert.equal(car.shipments.length, 1);
assert.equal(car.giveback_hours, 0); assert.equal(car.shipments[0].due, null, 'no give-back hours: no due time');
db.prepare("UPDATE members SET giveback_hours = 48 WHERE code = 'PRA'").run();
car = (await PRA.get('/api/v1/shipments/carrying')).data;
assert.equal(car.giveback_hours, 48);
assert.equal(Date.parse(car.shipments[0].due) - Date.parse(car.shipments[0].claimed_at), 48 * 3600e3, 'due is claim time plus give-back hours');
assert.match(car.shipments[0].due, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/, 'due is ISO UTC without milliseconds, like the other times');
db.prepare("UPDATE members SET giveback_hours = 0 WHERE code = 'PRA'").run();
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

// ------------------------------------------------ withdraw: the sender takes back a piece nobody has claimed yet
await PAC.post('/api/v1/shipments', { shipments: [{ ref: 'W-1', gateway: 'PANC', dest: 'PAGA', description: 'Handed over too early', lb: 250 },
  { ref: 'W-2', gateway: 'PANC', dest: 'PABE', description: 'Already claimed', lb: 180 }] });
assert.equal((await HER.post('/api/v1/shipments/PAC-W-1/withdraw')).status, 403, 'only the sender can withdraw');
r = await PAC.post('/api/v1/shipments/PAC-W-1/withdraw');
assert.equal(r.status, 200, 'the sender withdraws a waiting piece');
assert.equal((await PAC.get('/api/v1/shipments/PAC-W-1')).status, 404, 'it is gone');
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE shipment_id='PAC-W-1'").get().n, 0, 'with its history');
assert.ok(!(await PRA.get('/api/v1/shipments/waiting?gateway=PANC')).data.shipments.some((x) => x.id === 'PAC-W-1'), 'and off the board');
await PRA.post('/api/v1/shipments/PAC-W-2/claim');
assert.equal((await PAC.post('/api/v1/shipments/PAC-W-2/withdraw')).status, 409, 'not once someone has claimed it');
assert.equal((await PAC.post('/api/v1/shipments/PAC-NOPE/withdraw')).status, 404);
await PAC.post('/api/v1/shipments', { shipments: [{ ref: 'W-1', gateway: 'PANC', dest: 'PAGA', description: 'Handed over for real', lb: 250 }] });
assert.equal((await PAC.get('/api/v1/shipments/PAC-W-1')).data.shipment.status, 'waiting', 'the same reference can be handed over again');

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
assert.equal(db.prepare("SELECT hook_token FROM members WHERE code='ARC'").get().hook_token, hk.data.url.split('/').pop(), 'the address is kept so the airline can see it');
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

// one report delivers only its own pieces: three ARC pilots each hold a piece on the same route
await PAC.post('/api/v1/shipments', { shipments: [
  { ref: 'ARC-M1', gateway: 'PANC', dest: 'PAYA', description: 'Clinic supplies', lb: 140 },
  { ref: 'ARC-M2', gateway: 'PANC', dest: 'PAYA', description: 'School books', lb: 300 },
  { ref: 'ARC-M3', gateway: 'PANC', dest: 'PAYA', description: 'Hardware', lb: 260 }] });
await ARC.post('/api/v1/shipments/PAC-ARC-M1/claim', { pilot: 'ARC0001', flight: 'ARC 500' });
await ARC.post('/api/v1/shipments/PAC-ARC-M2/claim', { pilot: 'ARC0002' });
await ARC.post('/api/v1/shipments/PAC-ARC-M3/claim', { pilot: 'ARC0003' });
const st = (id) => db.prepare('SELECT status FROM shipments WHERE id=?').get(id).status;
await hookPost({ content: 'ARC500 landed PANC → PAYA' });
assert.deepEqual([st('PAC-ARC-M1'), st('PAC-ARC-M2'), st('PAC-ARC-M3')], ['delivered', 'claimed', 'claimed'], 'a flight number delivers the piece claimed for that flight only');
await hookPost({ embeds: [{ title: 'PIREP filed', description: 'ARC77 PANC → PAYA', fields: [{ name: 'Pilot', value: 'ARC0003 Sam' }] }] });
assert.deepEqual([st('PAC-ARC-M2'), st('PAC-ARC-M3')], ['claimed', 'delivered'], 'otherwise the piece held by the pilot named in the report');
await call('POST', '/api/admin/members/hook', { code: 'ARC', auto: true }, ADMIN);
await PAC.post('/api/v1/shipments', { shipments: [{ ref: 'ARC-M4', gateway: 'PANC', dest: 'PAYA', description: 'Fuel filters', lb: 90 }] });
await ARC.post('/api/v1/shipments/PAC-ARC-M4/claim', { pilot: 'ARC0004' });
await hookPost({ embeds: [{ title: 'ARC88 landed', fields: [{ name: 'Arrival', value: 'PAYA' }] }] });   // no flight match, no pilot, not even a departure
assert.deepEqual([st('PAC-ARC-M2'), st('PAC-ARC-M4')], ['delivered', 'claimed'], 'otherwise only the oldest claim, never every piece on the route');

// multipart, as Discord clients send with files
const fd = new FormData(); fd.append('payload_json', JSON.stringify({ content: 'ARC9 landed PANC-PAYA' }));
const mp = await worker.fetch(new Request('https://bridge.test' + hookPath, { method: 'POST', body: fd }), env);
assert.equal(mp.status, 204);
assert.equal((await call('GET', '/api/admin/hooks?code=ARC', undefined, ADMIN)).data.events[0].arr, 'PAYA');

// a new address replaces the old one
const hk2 = await call('POST', '/api/admin/members/hook', { code: 'ARC', new: true }, ADMIN);
assert.equal((await hookPost({ content: 'x' })).status, 404, 'the old address stops working');
assert.equal((await call('POST', new URL(hk2.data.url).pathname, { content: 'x' })).status, 204);

// ------------------------------------------------ accounts: staff invite an airline, its contact signs up and runs it
const jar = {};
async function web(method, path, body, who = 'x') {
  const headers = { 'content-type': 'application/json', 'x-interline': '1', 'cf-connecting-ip': '10.0.0.' + (who.length) };
  if (jar[who]) headers.cookie = Object.entries(jar[who]).map(([k, v]) => `${k}=${v}`).join('; ');
  const r = await worker.fetch(new Request('https://bridge.test' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  const set = r.headers.get('set-cookie'); if (set) { const [k, v] = set.split(';')[0].split('='); (jar[who] ||= {})[k] = v; }
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}
assert.equal((await web('GET', '/api/auth/me')).data.signed_in, false);
assert.equal((await web('GET', '/api/staff/members')).status, 401, 'staff pages need a sign-in');
assert.equal((await web('POST', '/api/auth/staff', { key: 'nope' }, 'staff')).status, 403);
assert.equal((await web('POST', '/api/auth/staff', { key: 'bridge-staff-key-123' }, 'staff')).status, 200);
assert.equal((await web('GET', '/api/auth/me?as=staff', undefined, 'staff')).data.role, 'staff');
assert.equal((await web('GET', '/api/auth/me', undefined, 'staff')).data.signed_in, false, 'a staff sign-in is not an airline sign-in');
const noHeader = await worker.fetch(new Request('https://bridge.test/api/staff/invite', { method: 'POST', headers: { cookie: 'ib_staff=' + jar.staff.ib_staff, 'content-type': 'application/json' }, body: '{}' }), env);
assert.equal(noHeader.status, 403, 'a cross-site form post (no X-Interline header) is refused');

// a brand-new airline: Pacific Northwest Cargo
let inv = await web('POST', '/api/staff/invite', { code: 'pnw', name: 'Pacific Northwest Cargo', site: 'https://pnwcargo.com', contact_name: 'Eddie' }, 'staff');
assert.equal(inv.status, 200); assert.equal(inv.data.new_member, true); assert.match(inv.data.link, /^https:\/\/bridge\.test\/join\/[A-Za-z0-9_-]+$/);
const joinTok = inv.data.link.split('/').pop();
let page = await web('GET', '/api/join/' + joinTok, undefined, 'eddie');
assert.equal(page.data.member.name, 'Pacific Northwest Cargo'); assert.equal(page.data.contact_name, 'Eddie');
assert.equal((await web('POST', '/api/join/' + joinTok, { name: 'Eddie', email: 'bad', password: 'longenough1' }, 'eddie')).status, 400);
assert.equal((await web('POST', '/api/join/' + joinTok, { name: 'Eddie', email: 'eddie@pnw.test', password: 'short' }, 'eddie')).status, 400);
let j = await web('POST', '/api/join/' + joinTok, { name: 'Eddie', email: 'Eddie@PNW.test', password: 'moose-and-freight' }, 'eddie');
assert.equal(j.status, 200, JSON.stringify(j.data));
assert.equal((await web('GET', '/api/join/' + joinTok, undefined, 'other')).status, 404, 'an invite link works once');
let me = (await web('GET', '/api/auth/me', undefined, 'eddie')).data;
assert.equal(me.member.code, 'PNW'); assert.equal(me.account.email, 'eddie@pnw.test');
assert.ok(!JSON.stringify(db.prepare('SELECT * FROM accounts').all()).includes('moose-and-freight'), 'passwords are stored hashed');
assert.equal((await web('GET', '/api/staff/members', undefined, 'eddie')).status, 401, 'an airline contact is not staff');

// staff and airline sign-ins live side by side in one browser (the founder runs both)
await web('POST', '/api/auth/staff', { key: 'bridge-staff-key-123' }, 'both');
let jb = await web('POST', '/api/staff/invite', { code: 'PNW', contact_name: 'Joseph' }, 'both');
await web('POST', '/api/join/' + jb.data.link.split('/').pop(), { name: 'Joseph', email: 'ops+pnw@pac.test', password: 'both-at-once' }, 'both');
assert.equal((await web('GET', '/api/my/freight', undefined, 'both')).status, 200, 'airline pages work');
assert.equal((await web('GET', '/api/staff/members', undefined, 'both')).status, 200, 'and staff pages still work after joining');
await web('POST', '/api/auth/logout?as=staff', {}, 'both');
assert.equal((await web('GET', '/api/staff/members', undefined, 'both')).status, 401);
assert.equal((await web('GET', '/api/my/freight', undefined, 'both')).status, 200, 'signing out of staff keeps the airline sign-in');
db.prepare("UPDATE accounts SET active = 0 WHERE email = 'ops+pnw@pac.test'").run();

// sign out, sign back in, wrong password
await web('POST', '/api/auth/logout', {}, 'eddie');
assert.equal((await web('GET', '/api/auth/me', undefined, 'eddie')).data.signed_in, false);
assert.equal((await web('POST', '/api/auth/login', { email: 'eddie@pnw.test', password: 'wrong-password' }, 'eddie')).status, 403);
assert.equal((await web('POST', '/api/auth/login', { email: 'EDDIE@pnw.test', password: 'moose-and-freight' }, 'eddie')).status, 200);

// connection: make a key (shown once) and use it on the API
let key = await web('POST', '/api/my/key', {}, 'eddie');
assert.match(key.data.key, /^ib_pnw_/);
const PNW = as(key.data.key);
assert.equal((await PNW.get('/api/v1/me')).data.member.code, 'PNW');
let conn = (await web('GET', '/api/my/connection', undefined, 'eddie')).data;
assert.ok(conn.key_set_at && conn.last_api_at, 'the page shows when the key was made and last used');
assert.equal(conn.hook_url, '');
let hookR = await web('POST', '/api/my/hook', { new: true }, 'eddie');
assert.match(hookR.data.hook_url, /\/api\/webhooks\/PNW\//);
conn = (await web('GET', '/api/my/connection', undefined, 'eddie')).data;
assert.equal(conn.hook_url, hookR.data.hook_url, 'the address stays visible to the airline');
assert.equal((await call('POST', new URL(conn.hook_url).pathname, { content: 'Send Event Test' })).status, 204);
conn = (await web('GET', '/api/my/connection', undefined, 'eddie')).data;
assert.equal(conn.hook_events.length, 1);
assert.equal((await web('POST', '/api/my/hook', { auto: true }, 'eddie')).data.hook_auto, true);

// freight by hand: PNW hands a piece over, PAC... no: ARC claims and PNW sees it; PNW claims PAC's piece at PANC
let ho = await web('POST', '/api/my/handover', { shipments: [{ ref: 'PNW-1', gateway: 'PANC', dest: 'PAOT', description: 'Generator spares', lb: 410, arrived_flight: 'PNW227' }] }, 'eddie');
assert.deepEqual(ho.data.accepted, ['PNW-PNW-1']);
await PAC.post('/api/v1/shipments', { shipments: [{ ref: 'PNW-T1', gateway: 'PANC', dest: 'PASW', description: 'Lab kits', lb: 180 }] });
let fr = (await web('GET', '/api/my/freight?gateway=PANC', undefined, 'eddie')).data;
assert.ok(fr.waiting.some((x) => x.id === 'PAC-PNW-T1') && !fr.waiting.some((x) => x.id === 'PNW-PNW-1'), 'waiting shows others\' freight, not your own');
assert.ok(fr.sent.some((x) => x.id === 'PNW-PNW-1'), 'your own handovers are under Sent');
assert.ok(fr.gateways.some((g) => g.gateway === 'PANC'));
assert.equal((await web('POST', '/api/my/shipments/PAC-PNW-T1/claim', { pilot: 'PNW0001' }, 'eddie')).status, 200);
await web('POST', '/api/my/handover', { shipments: [{ ref: 'PNW-W', gateway: 'PANC', dest: 'PAOT', description: 'Too early', lb: 30 }] }, 'eddie');
assert.equal((await web('POST', '/api/my/shipments/PNW-PNW-W/withdraw', {}, 'eddie')).status, 200, 'withdraw works from the airline page');
fr = (await web('GET', '/api/my/freight', undefined, 'eddie')).data;
assert.ok(fr.carrying.some((x) => x.id === 'PAC-PNW-T1'));
const dd = await web('POST', '/api/my/shipments/PAC-PNW-T1/deliver', { flight: 'PNW300' }, 'eddie');
assert.equal(dd.data.shipment.status, 'delivered'); assert.equal(dd.data.shipment.carrier_flight, 'PNW300');

// team: invite a teammate, remove them; can't remove yourself
let ti = await web('POST', '/api/my/team/invite', { name: 'Russ' }, 'eddie');
await web('POST', '/api/join/' + ti.data.link.split('/').pop(), { name: 'Russ', email: 'russ@pnw.test', password: 'second-contact' }, 'russ');
let team = (await web('GET', '/api/my/team', undefined, 'eddie')).data;
assert.equal(team.people.length, 2); assert.ok(team.people.find((p) => p.you).email === 'eddie@pnw.test');
const russ = team.people.find((p) => !p.you);
assert.equal((await web('POST', '/api/my/team/remove', { id: team.people.find((p) => p.you).id }, 'eddie')).status, 409);
assert.equal((await web('POST', '/api/my/team/remove', { id: russ.id }, 'eddie')).status, 200);
assert.equal((await web('GET', '/api/auth/me', undefined, 'russ')).data.signed_in, false, 'a removed teammate is signed out');

// a contact for an existing member (ARC) and a password reset by a new invite
inv = await web('POST', '/api/staff/invite', { code: 'ARC', contact_name: 'Eddie' }, 'staff');
assert.equal(inv.data.new_member, false);
assert.equal((await web('POST', '/api/join/' + inv.data.link.split('/').pop(), { name: 'Eddie', email: 'eddie@pnw.test', password: 'whatever-long' }, 'x2')).status, 409,
  'one email belongs to one airline');
await web('POST', '/api/join/' + inv.data.link.split('/').pop(), { name: 'Eddie A', email: 'eddie@arc.test', password: 'arctic-air-one' }, 'arc');
const reset = await web('POST', '/api/staff/invite', { code: 'ARC' }, 'staff');
await web('POST', '/api/join/' + reset.data.link.split('/').pop(), { name: 'Eddie A', email: 'eddie@arc.test', password: 'arctic-air-two' }, 'arc2');
assert.equal((await web('GET', '/api/auth/me', undefined, 'arc')).data.signed_in, false, 'a reset signs out the old sessions');
assert.equal((await web('POST', '/api/auth/login', { email: 'eddie@arc.test', password: 'arctic-air-two' }, 'arc3')).status, 200);
conn = (await web('GET', '/api/my/connection', undefined, 'arc3')).data;
assert.equal(conn.hook_url.split('/').pop(), hk2.data.url.split('/').pop(), 'an address made by staff earlier shows on the airline page');

// staff overview, switches
let sm = (await web('GET', '/api/staff/members', undefined, 'staff')).data.members;
const pnwRow = sm.find((m) => m.code === 'PNW');
assert.equal(pnwRow.people.length, 1); assert.ok(pnwRow.connection.api && pnwRow.connection.hook && pnwRow.connection.hook_auto);
assert.equal(pnwRow.counts.delivered, 1); assert.equal(pnwRow.counts.handed, 1);
assert.ok(!JSON.stringify(sm).includes('pass_hash') && !JSON.stringify(sm).includes('hook_token'), 'staff never see passwords or tokens');
await web('POST', '/api/staff/member', { code: 'PNW', active: false }, 'staff');
assert.equal((await web('GET', '/api/auth/me', undefined, 'eddie')).data.signed_in, false, 'switching an airline off locks its contacts out');
assert.equal((await PNW.get('/api/v1/me')).status, 401);
await web('POST', '/api/staff/member', { code: 'PNW', active: true }, 'staff');

// too many wrong passwords from one address
for (let i = 0; i < 10; i++) await web('POST', '/api/auth/login', { email: 'eddie@pnw.test', password: 'nope-nope-' + i }, 'brute');
assert.equal((await web('POST', '/api/auth/login', { email: 'eddie@pnw.test', password: 'moose-and-freight' }, 'brute')).status, 429, 'sign-in slows down after 10 misses');

// the web app is served for its pages
const assets = { fetch: async (req) => new Response('APP ' + new URL(req.url).pathname) };
for (const pth of ['/app', '/staff', '/signin', '/join/abc', '/app/freight']) {
  const r = await worker.fetch(new Request('https://bridge.test' + pth), { ...env, ASSETS: assets });
  assert.equal(await r.text(), 'APP /app', pth + ' (never /app.html, which Cloudflare redirects and the page would lose /staff)');
}

// ------------------------------------------------ networks, crew page, Discord alerts, digest, give-back
const posted = []; const realFetch = globalThis.fetch;
globalThis.fetch = async (u, o) => { posted.push({ url: String(u), body: JSON.parse(o.body) }); return new Response(null, { status: 204 }); };
const HOOK = 'https://discord.com/api/webhooks/123456789012/abcdefghijklmnopqrstuvwxyz_ABCDE';
// ARC (signed in as 'arc3') sets its network, crew code and alerts
assert.equal((await web('POST', '/api/my/crew', { network: { gateways: { panc: 'PAYA PALJ, PAGA', PAFA: [] } } }, 'arc3')).status, 200);
assert.equal((await web('POST', '/api/my/crew', { network: { gateways: { PANC: ['bad!'] } } }, 'arc3')).status, 400);
assert.equal((await web('POST', '/api/my/crew', { crew_code: 'abc' }, 'arc3')).status, 400, 'crew codes need 6 characters');
assert.equal((await web('POST', '/api/my/crew', { discord_webhook: 'https://evil.example/hook' }, 'arc3')).status, 400, 'only Discord webhooks');
assert.equal((await web('POST', '/api/my/crew', { crew_code: 'Moose-River-412', discord_webhook: HOOK, alert_mode: 'each', giveback_hours: 72 }, 'arc3')).status, 200);
assert.equal((await web('POST', '/api/my/crew', { giveback_hours: 2 }, 'arc3')).status, 400);
let crew = (await web('GET', '/api/my/crew', undefined, 'arc3')).data;
assert.deepEqual(crew.network.gateways, { PANC: ['PAYA', 'PALJ', 'PAGA'], PAFA: [] });
assert.ok(crew.crew_code_set && crew.discord_set && !JSON.stringify(crew).includes('abcdefghijklmnop'), 'the webhook token is masked');
assert.ok(!JSON.stringify(db.prepare("SELECT * FROM members WHERE code='ARC'").get()).includes('Moose-River'), 'crew code stored hashed');
assert.equal((await web('POST', '/api/my/crew/test', {}, 'arc3')).status, 200);
assert.equal(posted.at(-1).url, HOOK);

const hookPost2 = (msg) => call('POST', new URL(hk2.data.url).pathname, msg);
// a crew-page flight number typed with phpVMS's leg suffix still matches the report
await PAC.post('/api/v1/shipments', { shipments: [{ ref: 'LEG-0', gateway: 'PANC', dest: 'PAOM', description: 'Parts', lb: 90 },
  { ref: 'LEG-1', gateway: 'PANC', dest: 'PAOM', description: 'Mail', lb: 80 }] });
await ARC.post('/api/v1/shipments/PAC-LEG-0/claim', { pilot: 'ARC0022' });          // older: the fallback would pick this one
await ARC.post('/api/v1/shipments/PAC-LEG-1/claim', { pilot: 'ARC0021', flight: 'ARC3835/L.2' });
await call('POST', new URL(hk2.data.url).pathname, { embeds: [{ title: 'Flight ARC3835/L.2 Filed', author: { name: 'ARC114 - Dan E' },
  fields: [{ name: 'Dep.Airport', value: 'PANC' }, { name: 'Arr.Airport', value: 'PAOM' }] }] });
assert.deepEqual(['PAC-LEG-0', 'PAC-LEG-1'].map((id) => db.prepare('SELECT status FROM shipments WHERE id=?').get(id).status),
  ['claimed', 'delivered'], 'FA3835/L.2 is FA3835: the flight\'s own piece, not the older one');

// phpVMS v7's own "PIREP filed" post (Broadcast/PirepFiled): its Flight Time field is not the flight number
await PAC.post('/api/v1/shipments', { shipments: [{ ref: 'PV-1', gateway: 'PANC', dest: 'PABE', description: 'Clinic supplies', lb: 120 }] });
await ARC.post('/api/v1/shipments/PAC-PV-1/claim', { pilot: 'ARC0007', flight: 'ARC9002' });
await hookPost2({ embeds: [{ title: 'Flight ARC9002 Filed', author: { name: 'ARC0007 - Gene P' }, fields: [
  { name: 'Dep.Airport', value: 'PANC', inline: true }, { name: 'Arr.Airport', value: 'PABE', inline: true },
  { name: 'Equipment', value: 'N412AR', inline: true }, { name: 'Flight Time', value: '1h 12m', inline: true }, { name: 'Distance', value: '346.21 nmi' }] }] });
const pv = db.prepare("SELECT kind, flight, dep, arr, delivered FROM hook_events WHERE va='ARC' ORDER BY id DESC").get();
assert.deepEqual({ ...pv }, { kind: 'filed', flight: 'ARC9002', dep: 'PANC', arr: 'PABE', delivered: '["PAC-PV-1"]' }, 'a phpVMS PIREP reads right and delivers its piece');

// FreedomAir's real phpVMS post (FA8066, 8 Dec): bold labels ("**Dep.Airport**"), and the pilot typed only "8066" when claiming
await PAC.post('/api/v1/shipments', { shipments: [{ ref: 'FA-0', gateway: 'PANC', dest: 'PAOM', description: 'Parts', lb: 70 },
  { ref: 'FA-1', gateway: 'PANC', dest: 'PAOM', description: 'Mail', lb: 60 }] });
await ARC.post('/api/v1/shipments/PAC-FA-0/claim', { pilot: 'ARC0031' });            // older: the fallback would pick this one
await ARC.post('/api/v1/shipments/PAC-FA-1/claim', { pilot: 'ARC0032', flight: '8066' });
await hookPost2({ embeds: [{ type: 'rich', color: 747043, title: 'Flight ARC8066 Filed', url: null, description: '',
  thumbnail: { url: 'https://crewops.example/uploads/avatars/ARC114.jpg' }, author: { name: 'ARC114 - Dan E', url: 'https://crewops.example/profile/17' },
  timestamp: '2026-12-08T22:26:10.994963Z', fields: [
  { name: '**Dep.Airport**', value: 'PANC', inline: true }, { name: '**Arr.Airport**', value: 'PAOM', inline: true },
  { name: '**Equipment**', value: 'N737FA (B737)', inline: true }, { name: '**Flight Time**', value: '4h 36m', inline: true },
  { name: '**Distance**', value: '2389.26 mi', inline: true }] }] });
const fa = db.prepare("SELECT kind, flight, dep, arr, delivered FROM hook_events WHERE va='ARC' ORDER BY id DESC").get();
assert.deepEqual({ ...fa }, { kind: 'filed', flight: 'ARC8066', dep: 'PANC', arr: 'PAOM', delivered: '["PAC-FA-1"]' },
  'bold phpVMS labels are read, and a claim typed "8066" matches the report\'s ARC8066');
assert.equal(db.prepare("SELECT status FROM shipments WHERE id='PAC-FA-0'").get().status, 'claimed', 'the other piece waits for its own flight');

// Arctic Air's PAFA -> RK1 (10 Dec): Kavik's code is 3 characters, and the report wasn't read with an arrival
await PAC.post('/api/v1/shipments', { shipments: [{ ref: 'RK1-1', gateway: 'PAFA', dest: 'RK1', description: 'Camp supplies', lb: 300 },
  { ref: 'A69-1', gateway: 'PAFA', dest: 'A69', description: 'Mail', lb: 40 }] });
await ARC.post('/api/v1/shipments/PAC-RK1-1/claim', { pilot: 'ARC0007' });
await ARC.post('/api/v1/shipments/PAC-A69-1/claim', { pilot: 'ARC0008' });
await hookPost2({ embeds: [{ title: 'ACARS Flight Completed', description: 'AAC-2008 landed',
  fields: [{ name: 'Departure', value: 'PAFA' }, { name: 'Arrival', value: 'Kavik River (RK1)' }] }] });
let lev = db.prepare("SELECT kind, dep, arr, delivered FROM hook_events WHERE va='ARC' ORDER BY id DESC").get();
assert.deepEqual({ ...lev }, { kind: 'landed', dep: 'PAFA', arr: 'RK1', delivered: '["PAC-RK1-1"]' }, 'a 3-character local code like RK1 is read and delivers');
await hookPost2({ content: 'AAC-2009 completed PAFA → A69' });
lev = db.prepare("SELECT dep, arr, delivered FROM hook_events WHERE va='ARC' ORDER BY id DESC").get();
assert.deepEqual({ ...lev }, { dep: 'PAFA', arr: 'A69', delivered: '["PAC-A69-1"]' }, 'a local code is read from plain text too');
await hookPost2({ content: 'Flight AAC2010 completed, see you at the SEA side' });
lev = db.prepare("SELECT arr FROM hook_events WHERE va='ARC' ORDER BY id DESC").get();
assert.equal(lev.arr, '', 'ordinary 3-letter words are not airport codes');

// relay: ARC's system posts to one Discord webhook only, so the Bridge posts each message on to ARC's own channel
const RELAY = 'https://discord.com/api/webhooks/223456789012/relayrelayrelayrelayrelay_ABCDE';
assert.equal((await web('POST', '/api/my/hook', { relay: 'https://evil.example/hook' }, 'arc3')).status, 400, 'only Discord webhooks');
posted.length = 0;
assert.equal((await web('POST', '/api/my/hook', { relay: RELAY }, 'arc3')).status, 200);
assert.equal(posted.length, 1, 'turning it on posts a test'); assert.equal(posted[0].url, RELAY);
const rconn = (await web('GET', '/api/my/connection', undefined, 'arc3')).data;
assert.ok(rconn.relay_set && !JSON.stringify(rconn).includes('relayrelay'), 'the relay token is masked');
posted.length = 0;
await hookPost2({ username: 'FreedomAir', avatar_url: 'https://x.test/a.png', embeds: [{ title: 'PIREP filed', description: 'FA120 PAOM → PAUN' }], components: [{ type: 1 }], attachments: [] });
assert.equal(posted.length, 1); assert.equal(posted[0].url, RELAY);
assert.deepEqual(posted[0].body, { username: 'FreedomAir', avatar_url: 'https://x.test/a.png', embeds: [{ title: 'PIREP filed', description: 'FA120 PAOM → PAUN' }] },
  'posted on as the system sent it, without what a plain webhook can\'t send');
assert.equal(db.prepare("SELECT relayed FROM hook_events WHERE va='ARC' ORDER BY id DESC").get().relayed, 1);
assert.equal((await web('GET', '/api/my/connection', undefined, 'arc3')).data.hook_events[0].relayed, 1, 'the Connection page shows it was posted');
globalThis.fetch = async (u, o) => { posted.push({ url: String(u), body: JSON.parse(o.body) }); return new Response('{}', { status: 404 }); };
assert.equal((await hookPost2({ content: 'ARC9 landed PANC → PAYA' })).status, 204, 'a Discord refusal never fails the sender');
assert.equal(db.prepare("SELECT relayed FROM hook_events WHERE va='ARC' ORDER BY id DESC").get().relayed, -1);
assert.equal((await web('POST', '/api/my/hook', { relay: RELAY }, 'arc3')).status, 502, 'a webhook Discord refuses is not saved');
globalThis.fetch = async (u, o) => { posted.push({ url: String(u), body: JSON.parse(o.body) }); return new Response(null, { status: 204 }); };
assert.equal((await web('POST', '/api/my/hook', { relay: '' }, 'arc3')).status, 200);
posted.length = 0; await hookPost2({ content: 'Send Event Test' });
assert.equal(posted.length, 0, 'off: nothing is posted on');
assert.equal(db.prepare("SELECT relayed FROM hook_events WHERE va='ARC' ORDER BY id DESC").get().relayed, 0);

// the public networks list (PAC reads it)
const nets = (await call('GET', '/api/public/networks')).data;
assert.deepEqual(nets.members.find((m) => m.code === 'ARC').gateways.PANC, ['PAYA', 'PALJ', 'PAGA']);
assert.ok(nets.members.every((m) => m.gateways && typeof m.gateways === 'object'), 'members without a network are listed too, with no gateways');

// PAC hands over freight: one piece ARC flies to, one it doesn't, one at a gateway it doesn't use
posted.length = 0;
await PAC.post('/api/v1/shipments', { shipments: [
  { ref: 'NET-1', gateway: 'PANC', dest: 'PALJ', dest_name: 'Port Alsworth', description: 'Vaccines', lb: 35, note: 'Keep at 2-8 °C', arrived_flight: 'PAC8404' },
  { ref: 'NET-2', gateway: 'PANC', dest: 'PADL', description: 'Lab kits', lb: 180 },
  { ref: 'NET-3', gateway: 'KSEA', dest: 'KBFI', description: 'Not ARC', lb: 10 }] });
const toArc = posted.filter((x) => x.url === HOOK);
assert.equal(toArc.length, 1, 'one alert for the batch');
assert.match(toArc[0].body.embeds[0].description, /Vaccines/); assert.doesNotMatch(toArc[0].body.embeds[0].description, /Lab kits|Not ARC/, 'only freight ARC flies to');
assert.match(toArc[0].body.content, /\/crew\/ARC$/);

// the crew page: ARC's gateways, its destinations
let cp = (await call('GET', '/api/public/crew/ARC')).data;
assert.ok(cp.waiting.some((x) => x.id === 'PAC-NET-1') && !cp.waiting.some((x) => x.id === 'PAC-NET-2' || x.id === 'PAC-NET-3'));
assert.equal(cp.crew_ready, true); assert.equal(cp.giveback_hours, 72);
const crewPost = (what, id, body) => web('POST', `/api/crew/ARC/${what}/${id}`, body, 'crew-pilot-x');
assert.equal((await crewPost('claim', 'PAC-NET-1', { pilot: 'ARC0012', code: 'wrong-code' })).status, 403);
assert.equal((await crewPost('claim', 'PAC-NET-3', { pilot: 'ARC0012', code: 'moose-river-412' })).status, 409, 'not one of ARC\'s gateways');
let cl = await crewPost('claim', 'PAC-NET-1', { pilot: 'arc0012', code: '  moose-river-412 ' });
assert.equal(cl.status, 200, JSON.stringify(cl.data)); assert.equal(cl.data.shipment.carrier_pilot, 'ARC0012'); assert.equal(cl.data.shipment.carrier_va, 'ARC');
cp = (await call('GET', '/api/public/crew/ARC')).data;
assert.ok(cp.taken.some((x) => x.id === 'PAC-NET-1' && x.pilot === 'ARC0012' && x.due), 'shows as taken, with a due time');
assert.equal((await crewPost('release', 'PAC-NET-1', { pilot: 'ARC0099', code: 'moose-river-412' })).status, 409, 'only that pilot gives it back');
assert.equal((await crewPost('release', 'PAC-NET-1', { pilot: 'ARC0012', code: 'moose-river-412' })).status, 200);
cl = await crewPost('claim', 'PAC-NET-1', { pilot: 'ARC0012', code: 'moose-river-412', flight: 'arc 412' });
assert.equal(cl.data.shipment.carrier_flight, 'ARC412', 'a crew-page claim can carry the flight number, for exact automatic delivery');
assert.equal((await worker.fetch(new Request('https://bridge.test/api/crew/ARC/claim/PAC-NET-1', { method: 'POST', body: '{}' }), env)).status, 404, 'needs the X-Interline header');

// the hourly job: give-back after 72 h, digest for an airline on digests
db.prepare("UPDATE shipments SET claimed_at = '2020-01-01T00:00:00Z' WHERE id = 'PAC-NET-1'").run();
const jobs = []; await worker.scheduled({}, env, { waitUntil: (p) => jobs.push(p) }); const res = await Promise.all(jobs);
assert.equal(res[0].released, 1);
const back = (await PAC.get('/api/v1/shipments/PAC-NET-1')).data;
assert.equal(back.shipment.status, 'waiting'); assert.match(back.history.at(-1).detail, /Not delivered within 72 h \(ARC0012\)/);
await web('POST', '/api/my/crew', { alert_mode: 'digest' }, 'arc3');
db.prepare("UPDATE members SET digest_at = '' WHERE code = 'ARC'").run();
posted.length = 0;
const jobs2 = []; await worker.scheduled({}, env, { waitUntil: (p) => jobs2.push(p) }); const res2 = await Promise.all(jobs2);
assert.equal(res2[0].digests, 1); assert.match(posted[0].body.embeds[0].title, /new interline/);
posted.length = 0;
await PAC.post('/api/v1/shipments', { shipments: [{ ref: 'NET-4', gateway: 'PANC', dest: 'PAYA', description: 'Outboard parts', lb: 90 }] });
assert.equal(posted.filter((x) => x.url === HOOK).length, 0, 'on digests, no alert per piece');
const jobs3 = []; await worker.scheduled({}, env, { waitUntil: (p) => jobs3.push(p) }); assert.equal((await Promise.all(jobs3))[0].digests, 0, 'digests every 6 hours, not every hour');
// a member with its own code publishes its network with its key (PAC does this every hour)
assert.equal((await PAC.post('/api/v1/network', { gateways: { KCVG: [], PANC: [] } })).status, 200);
assert.deepEqual((await PAC.get('/api/v1/network')).data.network.gateways, { KCVG: [], PANC: [] });
assert.ok((await call('GET', '/api/public/networks')).data.members.some((m) => m.code === 'PAC' && 'KCVG' in m.gateways));
assert.equal((await PAC.post('/api/v1/network', { gateways: { 'X!': [] } })).status, 400);
// automatic freight: PNW (no cargo system of its own) lands at Anchorage, ARC's gateway, and freight appears for ARC
const pnwHook = new URL(hookR.data.hook_url).pathname;
const landing = (flight, dep, arr, word = 'landed') => worker.fetch(new Request('https://bridge.test' + pnwHook, { method: 'POST',
  headers: { 'content-type': 'application/json' }, body: JSON.stringify({ embeds: [{ title: `${flight} ${word}`, fields: [{ name: 'Departure', value: dep }, { name: 'Arrival', value: arr }] }] }) }), env);
const pnwFreight = () => db.prepare("SELECT * FROM shipments WHERE from_va = 'PNW' AND id LIKE 'PNW-AF%'").all();
await landing('PNW210', 'KSEA', 'PANC');
assert.equal(pnwFreight().length, 0, 'off by default');
assert.equal((await web('POST', '/api/my/crew', { auto_freight: true }, 'eddie')).status, 200);
assert.equal((await web('GET', '/api/my/crew', undefined, 'eddie')).data.auto_freight, true);
assert.equal((await landing('PNW210', 'KSEA', 'PANC')).status, 204);
let af = pnwFreight();
assert.equal(af.length, 1, 'one piece, for ARC (PAC names no airports at PANC, so it gets nothing)');
assert.ok(['PAYA', 'PALJ', 'PAGA'].includes(af[0].dest) && af[0].gateway === 'PANC' && af[0].status === 'waiting' && af[0].arrived_flight === 'PNW210', JSON.stringify(af[0]));
assert.ok(af[0].lb > 0 && af[0].description, 'a real description and weight');
await landing('PNW210', 'KSEA', 'PANC', 'PIREP filed');
assert.equal(pnwFreight().length, 1, 'the same flight reported twice makes it once');
assert.ok((await call('GET', '/api/public/crew/ARC')).data.waiting.some((x) => x.id === af[0].id), 'ARC\'s pilots see it on their crew page');
assert.match((await PNW.get(`/api/v1/shipments/${af[0].id}`)).data.history[0].detail, /PNW210 landed PANC \(automatic freight\)/);
await landing('PNW211', 'PANC', 'KSEA');
assert.equal(pnwFreight().length, 1, 'nobody flies on from Seattle: nothing made');
await landing('PNW212', 'KSEA', 'PANC', 'departed');
assert.equal(pnwFreight().length, 1, 'only landings make freight');
await web('POST', '/api/my/crew', { auto_freight: false }, 'eddie');
await landing('PNW213', 'KSEA', 'PANC');
assert.equal(pnwFreight().length, 1, 'switched off: nothing');

// FSHub's own webhook format ("raw" delivery): flight.arrived reads as a landing, flight.departed doesn't make freight
const fshub = (type, data) => worker.fetch(new Request('https://bridge.test' + pnwHook, { method: 'POST',
  headers: { 'content-type': 'application/json' }, body: JSON.stringify({ _variant: '1.0', _type: type, _sent: 1, _data: data }) }), env);
await web('POST', '/api/my/crew', { auto_freight: true }, 'eddie');
assert.equal((await fshub('flight.departed', { plan: { flight_no: 'PNW300', departure: 'KSEA', arrival: 'PANC' }, airport: { icao: 'KSEA' } })).status, 204);
assert.equal(pnwFreight().length, 1, 'FSHub take-off: nothing made');
assert.equal((await fshub('flight.arrived', { plan: { flight_no: 'PNW300', departure: 'KSEA', arrival: 'PANC' }, airport: { icao: 'PANC' }, landing_rate: -125 })).status, 204);
assert.equal(pnwFreight().length, 2, 'FSHub landing at a member gateway makes freight');
assert.ok(pnwFreight().some((x) => x.arrived_flight === 'PNW300' && x.gateway === 'PANC'));
await fshub('flight.completed', { plan: { callsign: 'PNW300', icao_dep: 'KSEA', icao_arr: 'PANC' }, geo: 'x'.repeat(200000) });
assert.equal(pnwFreight().length, 2, 'the full flight report for the same flight, big as it is, makes it once');
const fsEv = (await web("GET", "/api/my/connection", undefined, "eddie")).data.hook_events;
assert.deepEqual(fsEv.slice(0, 3).map((e) => [e.kind, e.flight, e.dep, e.arr]),
  [['filed', 'PNW300', 'KSEA', 'PANC'], ['landed', 'PNW300', 'KSEA', 'PANC'], ['started', 'PNW300', 'KSEA', 'PANC']]);
await web('POST', '/api/my/crew', { auto_freight: false }, 'eddie');

// the delivered feed: what PNW delivered, how it was confirmed, and FSHub's own flight and pilot IDs (FAE's ask)
const PNW2 = as((await web('POST', '/api/my/key', {}, 'eddie')).data.key);
await call('POST', '/api/admin/members/hook', { code: 'PNW', auto: true }, ADMIN);
await PAC.post('/api/v1/shipments', { shipments: [
  { ref: 'FD-1', gateway: 'KSEA', dest: 'PANC', description: 'Seafood totes', lb: 1800, pcs: 6 },
  { ref: 'FD-2', gateway: 'KSEA', dest: 'PAJN', description: 'Hardware', lb: 400 },
  { ref: 'FD-3', gateway: 'KSEA', dest: 'PAKT', description: 'Parts', lb: 250 }] });
await PNW2.post('/api/v1/shipments/PAC-FD-1/claim', { pilot: 'PNW0002', flight: 'PNW301' });
await fshub('flight.arrived', { id: 9912345, user: { id: 4471, name: 'Ron B' }, plan: { flight_no: 'PNW301', departure: 'KSEA', arrival: 'PANC' }, airport: { icao: 'PANC' } });
await PNW2.post('/api/v1/shipments/PAC-FD-2/deliver', { pilot: 'PNW0003', flight: 'PNW77' });
await web('POST', '/api/my/shipments/PAC-FD-3/deliver', {}, 'eddie');
const feed = (await PNW2.get('/api/v1/shipments/delivered?since=2000-01-01T00:00:00Z')).data;
const fById = Object.fromEntries(feed.deliveries.map((d) => [d.shipment_id, d]));
const fd1 = fById['PAC-FD-1'];
assert.deepEqual([fd1.weight, fd1.weight_unit, fd1.departure, fd1.arrival, fd1.delivered, fd1.confirmed_by, fd1.pilot_id, fd1.flight, fd1.report_source],
  [1800, 'lb', 'KSEA', 'PANC', true, 'flight_report', 'PNW0002', 'PNW301', 'fshub'], 'an FSHub landing delivered it');
assert.deepEqual(fd1.fshub, { flight_id: '9912345', pilot_id: '4471' }, "FSHub's own flight and pilot IDs");
assert.ok(fd1.delivered_at && fd1.pcs === 6 && fd1.description === 'Seafood totes');
assert.deepEqual([fById['PAC-FD-2'].confirmed_by, fById['PAC-FD-2'].fshub, fById['PAC-FD-2'].pilot_id], ['api', null, 'PNW0003']);
assert.equal(fById['PAC-FD-3'].confirmed_by, 'manual', "pressed Delivered on the member's own page");
assert.ok(feed.next_since && feed.more === false);
assert.ok(!feed.deliveries.some((d) => !d.shipment_id.startsWith('PAC-') || d.from_va === 'PNW'), "only what PNW carried");
const later = (await PNW2.get('/api/v1/shipments/delivered?since=' + feed.next_since)).data;
assert.ok(later.deliveries.length >= 1 && later.deliveries.every((d) => d.delivered_at >= feed.next_since), 'poll from next_since');
assert.equal((await PNW2.get('/api/v1/shipments/delivered?limit=1&since=2000-01-01T00:00:00Z')).data.more, true, 'paged');
assert.equal((await PNW2.get('/api/v1/shipments/delivered?since=yesterday')).status, 400);
assert.equal((await PRA.get('/api/v1/shipments/delivered?since=2000-01-01T00:00:00Z')).data.deliveries.find((d) => d.shipment_id === 'PAC-FD-1'), undefined,
  "another member never sees PNW's deliveries");
await call('POST', '/api/admin/members/hook', { code: 'PNW', auto: false }, ADMIN);

// calls the Bridge turns away are logged for the member (never the token): old address, GET, unreadable body
const evs = async () => (await web('GET', '/api/my/connection', undefined, 'eddie')).data.hook_events;
const hookBase = pnwHook.split('/').slice(0, 4).join('/');
await worker.fetch(new Request('https://bridge.test' + hookBase + '/' + 'x'.repeat(24), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }), env);
assert.match((await evs())[0].kind, /^refused: old or wrong address/);
await worker.fetch(new Request('https://bridge.test' + pnwHook, { method: 'GET' }), env);
assert.match((await evs())[0].kind, /^refused: GET instead of POST/);
await worker.fetch(new Request('https://bridge.test' + pnwHook, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'flight=PNW9&arr=PANC' }), env);
let ev0 = (await evs())[0];
assert.match(ev0.kind, /^refused: couldn't read the message \(application\/x-www-form-urlencoded\)/);
assert.equal(ev0.raw, undefined, 'members see the reading, staff see the raw text');
assert.equal((await worker.fetch(new Request('https://bridge.test' + pnwHook + '/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'PNW77 landed KSEA → PANC' }) }), env)).status, 204, 'a trailing slash still works');
assert.equal((await evs())[0].kind, 'landed');

globalThis.fetch = realFetch;
for (const pth of ['/crew/ARC']) {
  const r = await worker.fetch(new Request('https://bridge.test' + pth), { ...env, ASSETS: assets });
  assert.equal(await r.text(), 'APP /app', pth);
}

console.log('Interline Bridge tests passed.');
