export class CargoError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export const reject = (code, status) => { throw new CargoError(code, status); };
export const requireThat = (condition, code = "INVALID_INPUT", status = 400) => {
  if (!condition) reject(code, status);
};
export const own = (record, key) => Object.hasOwn(record, key);
export const MAX_MASS = 250_000_000;
export const MAX_VOLUME = 1_000_000_000;
export const MAX_PIECES = 20;
export const CAPABILITIES = ["loose", "uld", "split", "special"];
export const DECKS = ["main", "lower", "bulk"];
export const HANDLING = ["mail", "express", "perishable", "temperature_controlled", "pharmaceutical",
  "live_animals", "valuable", "dangerous_goods", "oversized", "heavy", "aircraft_engine"];

export function object(x, required, optional = []) {
  requireThat(x && typeof x === "object" && !Array.isArray(x));
  const keys = Object.keys(x);
  requireThat(required.every(k => own(x, k)) && keys.every(k => required.includes(k) || optional.includes(k)));
  return x;
}
export function string(x, pattern) {
  requireThat(typeof x === "string" && pattern.test(x));
  return x;
}
export const id = x => string(x, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/);
export const airport = x => string(x, /^[A-Z0-9]{3,4}$/);
export const memberCode = x => string(x, /^[A-Z0-9]{2,6}$/);
export const label = x => string(x, /^[^\u0000-\u001f\u007f]{1,200}$/u);
export function integer(x, min, max) {
  requireThat(Number.isSafeInteger(x) && x >= min && x <= max);
  return x;
}
export function bool(x) {
  requireThat(typeof x === "boolean");
  return x;
}
export function choice(x, allowed) {
  requireThat(allowed.includes(x));
  return x;
}
export function list(x, min, max, parse) {
  requireThat(Array.isArray(x) && x.length >= min && x.length <= max);
  return x.map(parse);
}
export function distinct(items) {
  requireThat(new Set(items).size === items.length);
  return items;
}
export const ids = (x, min = 1, max = MAX_PIECES) => distinct(list(x, min, max, id));
export const handling = x => distinct(list(x, 0, HANDLING.length, v => choice(v, HANDLING)));
export const dimensions = x => {
  const d = list(x, 3, 3, v => integer(v, 1, 20_000));
  return d;
};
export const cube = d => Math.ceil(d.reduce((a, b) => a * b, 1) / 1000);
export const positiveMass = x => integer(x, 1, MAX_MASS);
export const volume = x => integer(x, 1, MAX_VOLUME);
export const source = x => {
  object(x, ["organization", "title", "url", "revision", "section"]);
  label(x.organization); label(x.title); label(x.revision); label(x.section);
  string(x.url, /^https:\/\/[^\s<>]{1,350}$/);
  return x;
};

export function futureTime(x, now, maxMs = 7 * 864e5) {
  const t = Date.parse(string(x, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/));
  requireThat(t > now && t <= now + maxMs, "STALE_CAPACITY_DECLARATION", 422);
  const normalized = new Date(t).toISOString();
  requireThat(x === normalized || x === normalized.replace(".000Z", "Z"));
  return normalized;
}

export async function readBody(request) {
  requireThat(/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") || ""), "JSON_REQUIRED", 415);
  const max = 32 * 1024;
  requireThat(Number(request.headers.get("content-length") || 0) <= max, "REQUEST_TOO_LARGE", 413);
  requireThat(request.body);
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > max) {
        await reader.cancel().catch(() => {});
        reject("REQUEST_TOO_LARGE", 413);
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    if (error instanceof CargoError) throw error;
    reject("INVALID_JSON");
  } finally {
    reader.releaseLock();
  }
}

// Bounded canonicalization prevents a maliciously nested JSON body from exhausting recursion.
export function canonical(x, depth = 0) {
  requireThat(depth <= 16);
  if (Array.isArray(x)) return "[" + x.map(v => canonical(v, depth + 1)).join(",") + "]";
  if (x !== null && typeof x === "object") {
    return "{" + Object.keys(x).sort().map(k => JSON.stringify(k) + ":" + canonical(x[k], depth + 1)).join(",") + "}";
  }
  return JSON.stringify(x);
}

export function page(url) {
  const rawLimit = url.searchParams.get("limit") ?? "25";
  requireThat(/^\d{1,2}$/.test(rawLimit));
  const limit = integer(Number(rawLimit), 1, 50);
  const cursor = url.searchParams.get("after");
  return { limit, after: cursor === null ? "" : id(cursor) };
}

export function pageResult(rows, limit, key = "id") {
  const items = rows.slice(0, limit);
  return { items, next_after: rows.length > limit ? items.at(-1)[key] : null };
}
