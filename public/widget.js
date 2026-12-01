/* Interline Bridge freight widget: a live list of interline freight waiting at one airline's gateways.
   <div id="interline-freight"></div>
   <script src="https://bridge.pac-va.com/widget.js" data-airline="ARC" async></script>
   Optional: data-theme="dark", data-limit="8", data-target="some-element-id". Read-only; Claim opens the crew page. */
(function () {
  var me = document.currentScript || document.querySelector('script[src*="widget.js"][data-airline]');
  if (!me) return;
  var code = String(me.getAttribute("data-airline") || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
  var base = me.src.replace(/\/widget\.js.*$/, "");
  var dark = me.getAttribute("data-theme") === "dark";
  var limit = Math.max(1, Math.min(30, parseInt(me.getAttribute("data-limit") || "8", 10) || 8));
  var host = document.getElementById(me.getAttribute("data-target") || "interline-freight");
  if (!host) { host = document.createElement("div"); me.parentNode.insertBefore(host, me); }
  var c = dark ? { bg: "#13202E", line: "#26384C", ink: "#E6EDF5", muted: "#9AA8B8", link: "#D8AD53", foot: "#0E1925" }
               : { bg: "#FFFFFF", line: "#E4E7EC", ink: "#16222E", muted: "#5B6673", link: "#0E2A47", foot: "#F5F6F8" };
  var esc = function (v) { return String(v == null ? "" : v).replace(/[&<>"']/g, function (ch) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]; }); };
  function draw(d) {
    var crew = base + "/crew/" + code;
    var rows = (d.waiting || []).slice(0, limit).map(function (x) {
      return '<a href="' + crew + '" target="_blank" rel="noopener" style="display:flex;gap:10px;align-items:center;padding:9px 12px;border-bottom:1px solid ' + c.line + ';color:' + c.ink + ';text-decoration:none">' +
        '<span style="flex:1;min-width:0"><b style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(x.description) + '</b>' +
        '<span style="font:12px ui-monospace,Menlo,Consolas,monospace;color:' + c.muted + '">' + esc(x.gateway) + ' → ' + esc(x.dest) + (x.dest_name ? ' · ' + esc(x.dest_name) : '') + '</span></span>' +
        '<span style="white-space:nowrap;color:' + c.muted + ';font-size:13px">' + Number(x.lb || 0).toLocaleString("en-US") + ' lb</span>' +
        '<span style="white-space:nowrap;color:' + c.link + ';font-weight:600;font-size:13px">Claim ›</span></a>';
    }).join("");
    host.innerHTML = '<div style="font:14px/1.45 Inter,system-ui,-apple-system,Segoe UI,sans-serif;background:' + c.bg + ';border:1px solid ' + c.line + ';color:' + c.ink + ';max-width:100%;overflow:hidden">' +
      (rows || '<div style="padding:14px 12px;color:' + c.muted + '">No interline freight waiting at ' + esc(d.member ? d.member.name : code) + '\'s gateways right now.</div>') +
      '<div style="padding:7px 12px;font-size:11.5px;color:' + c.muted + ';background:' + c.foot + '">Live from the <a href="' + crew + '" target="_blank" rel="noopener" style="color:' + c.link + '">Interline Bridge</a>' +
      ((d.waiting || []).length > limit ? ' · ' + ((d.waiting.length - limit)) + ' more on the crew page' : '') + '</div></div>';
  }
  function load() {
    fetch(base + "/api/public/crew/" + code).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { if (d) draw(d); else host.textContent = ""; }).catch(function () { /* offline: leave it */ });
  }
  load(); setInterval(load, 5 * 60 * 1000);
})();
