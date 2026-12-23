import { canonical, CargoError, reject } from "./input.mjs";

export const encode = JSON.stringify;
export const decode = JSON.parse;
export const cargoId = kind => `cg-${kind}-${crypto.randomUUID()}`;
export const reply = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
});

export function storage(binding) {
  // On a replicated database the command's first read must come from primary. Every command
  // also checks the revision in its write batch, so further reads cannot commit a mixed snapshot.
  const db = binding.withSession ? binding.withSession("first-primary") : binding;
  const stmt = (sql, ...args) => db.prepare(sql).bind(...args);
  return {
    stmt,
    first: (sql, ...args) => stmt(sql, ...args).first(),
    all: async (sql, ...args) => (await stmt(sql, ...args).all()).results,
    batch: stmts => db.batch(stmts),
  };
}

export const settings = db => db.first("SELECT enabled, revision FROM cargo_settings WHERE singleton=1");
export const memberships = async (db, code) => {
  const row = await db.first("SELECT grants, capabilities FROM cargo_members WHERE code=?", code);
  return row ? { grants: decode(row.grants), capabilities: decode(row.capabilities) } : { grants: [], capabilities: [] };
};
export const requireCapability = (caps, name) => {
  if (!caps.includes(name)) reject("UNSUPPORTED_AIRLINE_CAPABILITY", 403);
};
export const audit = (db, actor, member, subject, action, detail = {}) => db.stmt(
  "INSERT INTO cargo_events(actor, member, subject, action, at, detail) VALUES(?,?,?,?,?,?)",
  actor, member, subject, action, new Date().toISOString(), encode(detail),
);

export async function command(db, state, actor, key, path, input, plan) {
  const request = canonical([path, input]);
  async function receipt() {
    const row = await db.first("SELECT request,status,response FROM cargo_receipts WHERE actor=? AND operation=?", actor, key);
    if (!row) return null;
    if (row.request !== request) reject("OPERATION_ID_REUSED", 409);
    return reply(decode(row.response), row.status, { "x-cargo-replayed": "true" });
  }
  const prior = await receipt();
  if (prior) return prior;
  let work;
  try {
    work = await plan();
  } catch (error) {
    if (error instanceof CargoError) {
      const concurrent = await receipt();
      if (concurrent) return concurrent;
    }
    throw error;
  }
  const { writes, body, status = 200, deadline = null } = work;
  const commit = db.stmt(
    "INSERT INTO cargo_receipts(actor,operation,request,status,response) VALUES(?,?,?,?,?)",
    actor, key, request, status, encode(body),
  );
  try {
    // A stale revision must abort the entire batch. A zero-row UPDATE would not. The
    // CHECK constraint is deliberate, and all enhanced writes go through this one guard.
    await db.batch([
      db.stmt(`UPDATE cargo_settings SET revision=CASE WHEN revision=? AND
        (? IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ','now') < ?) THEN revision+1 ELSE -1 END WHERE singleton=1`,
      state.revision, deadline, deadline),
      ...writes,
      commit,
    ]);
  } catch (error) {
    const saved = await receipt();
    if (saved) return saved;
    const latest = await settings(db);
    if (latest?.revision !== state.revision) reject("CONCURRENT_UPDATE", 409);
    if (deadline && Date.parse(deadline) <= Date.now()) reject("STALE_CAPACITY_DECLARATION", 409);
    if (/UNIQUE constraint failed/i.test(String(error))) reject("RECORD_ALREADY_EXISTS", 409);
    throw error;
  }
  return reply(body, status);
}

export async function memberOperation(db, actor, key) {
  const saved = await db.first("SELECT status,response FROM cargo_receipts WHERE actor=? AND operation=?", actor, key);
  if (!saved) reject("OPERATION_NOT_FOUND", 404);
  return { status: saved.status, response: decode(saved.response) };
}

export async function intakeLimit(db, member, action, maximum) {
  const day = new Date().toISOString().slice(0, 10);
  const row = await db.first(
    "SELECT COUNT(*) AS n FROM (SELECT 1 FROM cargo_events WHERE member=? AND action=? AND at>=? LIMIT ?)",
    member, action, day, maximum,
  );
  if (row.n >= maximum) reject("INTAKE_LIMIT_REACHED", 429);
}
