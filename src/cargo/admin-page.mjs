export function adminPage() {
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Enhanced cargo administration</title>
<style nonce="${nonce}">
body{font:1rem system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem;color:#172435}
fieldset{border:1px solid #bac5d1;margin:1rem 0;padding:1rem}label,button,select,input{margin:.25rem}
textarea{width:100%;min-height:8em;box-sizing:border-box}pre{overflow:auto;background:#eef2f6;padding:1rem}
button{font:inherit}a{color:#174a80}#disable{font-weight:bold} [hidden]{display:none}
</style>
<header><a href="/staff">Back to Interline staff</a><h1>Enhanced cargo administration</h1></header>
<p id="status" role="status"></p>
<button id="disable" type="button">Disable enhanced intake</button>
<fieldset><legend>Inspect</legend>
<label>Record type <select id="table">
<option value="settings">Feature status</option><option value="members">Airline grants</option>
<option value="profiles">Operational aircraft profiles</option><option value="uld-types">Approved ULD types</option>
<option value="shipments">Shipments</option><option value="pieces">Pieces and contents</option>
<option value="ulds">Physical ULDs</option><option value="flights">Flight declarations</option>
<option value="allocations">Reservations and recovery</option><option value="events">Audit events</option>
<option value="diagnostics">Rejection and fallback diagnostics</option>
</select></label>
<label id="airline-label" hidden>Airline <input id="airline" maxlength="6"></label>
<button id="load" type="button">Load</button><button id="next" type="button" hidden>Next page</button>
</fieldset>
<fieldset><legend>Approved configuration</legend>
<label>Operation <select id="command"><option value="members">Change airline grants</option>
<option value="profiles">Approve aircraft profile</option><option value="uld-types">Approve ULD type</option>
<option value="retire">Retire profile or ULD type</option><option value="settings">Change intake setting</option></select></label>
<label for="body">Request JSON</label><textarea id="body" spellcheck="false"></textarea>
<button id="save" type="button">Submit configuration</button>
</fieldset>
<pre id="result" aria-label="Cargo records"></pre>
<script nonce="${nonce}">
const el = id => document.getElementById(id);
let cursor = null;
let pending = null;
async function call(route, method, body, options = {}) {
  for (const key of ['load', 'next', 'save', 'disable']) el(key).disabled = true;
  try {
    const headers = { 'X-Interline': '1' };
    if (body) {
      headers['Content-Type'] = 'application/json';
      const intent = route + '\\n' + body;
      if (pending?.intent !== intent) pending = { intent, key: crypto.randomUUID() };
      headers['Idempotency-Key'] = pending.key;
    }
    const result = await fetch('/api/v1/cargo/admin/' + route, { method, headers, body });
    const data = await result.json();
    el('status').textContent = result.ok ? 'Request completed.' : 'Request failed. ' + (data.error?.code || result.status);
    el('result').textContent = JSON.stringify(data, null, 2);
    if (options.page) {
      cursor = data.next_after ?? null;
      el('next').hidden = cursor === null;
    }
    if (body && result.ok) pending = null;
  } catch {
    el('status').textContent = 'Request unavailable. Retry the same configuration to check its outcome.';
  } finally {
    for (const key of ['load', 'next', 'save', 'disable']) el(key).disabled = false;
  }
}
function inspect(after) {
  const name = el('table').value;
  const query = new URLSearchParams();
  if (name === 'flights') query.set('member', el('airline').value.trim().toUpperCase());
  if (after !== null) query.set('after', after);
  call(name + '?' + query, 'GET', undefined, { page: true });
}
el('table').addEventListener('change', () => {
  el('airline-label').hidden = el('table').value !== 'flights';
  el('next').hidden = true;
});
el('airline').addEventListener('input', () => { el('next').hidden = true; });
el('load').addEventListener('click', () => inspect(null));
el('next').addEventListener('click', () => inspect(cursor));
el('disable').addEventListener('click', () => call('settings', 'POST', '{"enabled":false}'));
el('save').addEventListener('click', () => call(el('command').value, 'POST', el('body').value));
inspect(null);
</script></html>`, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "x-content-type-options": "nosniff",
    },
  });
}
