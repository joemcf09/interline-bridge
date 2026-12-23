// Run from repository root with Node 22+. The original assertions execute for every case.
// Freeze only the clock and fixture entropy, then compare complete response bytes and headers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const baseline = "cd6c1071dab94216e5d7bb6b749ebd72ee0e0ed0";
const source = path => execFileSync("git", ["show", baseline + ":" + path], { encoding: "utf8" });
const fixture = source("tests/bridge.mjs");
const schema = source("schema.sql");
const migration = readFileSync(new URL("../migrations/cargo/0001-cargo.sql", import.meta.url), "utf8");
const oldUrl = "data:text/javascript;base64," + Buffer.from(source("src/worker.js")).toString("base64");
const newUrl = new URL("../src/worker.js", import.meta.url).href;
const temp = mkdtempSync(join(tmpdir(), "bridge-parity-"));

function capture(name, workerUrl, scenario = "") {
  const out = join(temp, name + ".json");
  const preamble = `
    import { writeFileSync } from "node:fs";
    const transcript = [];
    const NativeDate = Date;
    globalThis.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [1798020000000])); }
      static now() { return 1798020000000; }
    };
    let entropy = 1012;
    Object.defineProperty(crypto, "getRandomValues", { value(bytes) {
      for (let i=0; i<bytes.length; i++) {
        entropy = (Math.imul(entropy, 1664525) + 1013904223) >>> 0;
        bytes[i] = entropy >>> 24;
      }
      return bytes;
    }});
    const original = (await import(${JSON.stringify(workerUrl)})).default;
    const worker = {
      scheduled: original.scheduled,
      async fetch(request, env) {
        const response = await original.fetch(request, env);
        transcript.push([request.method, new URL(request.url).pathname, response.status,
          [...response.headers], await response.clone().text()]);
        return response;
      },
    };
  `;
  const script = fixture
    .replace(/^const read =.*$/m, `const read = () => ${JSON.stringify(schema)};`)
    .replace(/^const \{ default: worker \}.*$/m, preamble)
    .replace("async function call(method", scenario + "\nasync function call(method")
    + `\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify(transcript));\n`;
  const file = join(temp, name + ".mjs");
  writeFileSync(file, script);
  execFileSync(process.execPath, [file], { stdio: "pipe" });
  return readFileSync(out, "utf8");
}

try {
  const blank = capture("baseline", oldUrl);
  const rows = JSON.parse(blank).length;
  const migrated = `
    const cargo = new DatabaseSync(":memory:");
    cargo.exec(${JSON.stringify(migration)});
    env.CARGO_DB = d1(cargo);
  `;
  const enabled = migrated + `
    env.ENHANCED_CARGO_ENABLED = "true";
    cargo.exec("UPDATE cargo_settings SET enabled=1; INSERT INTO cargo_members VALUES ('ARC','[\\"loose\\"]','[\\"loose\\"]');");
  `;
  const cases = [
    ["no-binding", newUrl, ""],
    ["disabled-migrated", newUrl, migrated],
    ["other-airline-enabled", newUrl, enabled],
    ["failed-binding", newUrl, 'env.ENHANCED_CARGO_ENABLED="true"; env.CARGO_DB={prepare(){ throw new Error("fixture outage"); }};'],
    ["legacy-code-rollback", oldUrl, enabled],
  ];
  for (const [label, url, scenario] of cases) {
    assert.equal(capture(label, url, scenario), blank, label);
    console.log(`${label}: ${rows} legacy responses match exactly`);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
