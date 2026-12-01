// Diagnostic probe v2: report exactly what Cloudflare Turnstile says for a url+sitekey.
// usage: node tools/probe.js <url> <sitekey> [timeoutMs]
const { connect } = require("puppeteer-real-browser");

const url = process.argv[2];
const siteKey = process.argv[3];
const timeout = Number(process.argv[4] || 35000);

if (!url || !siteKey) {
  console.error("usage: node tools/probe.js <url> <sitekey> [timeoutMs]");
  process.exit(1);
}

const html = (sk) => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>probe</title></head>
<body>
<div class="turnstile"></div>
<pre id="log" style="font-size:12px"></pre>
<script>
  window.__msgs = [];
  const push = (m) => { window.__msgs.push(m); document.getElementById('log').textContent = window.__msgs.join('\\n'); };
  window.__state = { rendered: false, err: null, token: null, widgetId: null };
  window.onloadTurnstileCallback = function () {
    push('api.js loaded');
    try {
      window.__state.widgetId = turnstile.render('.turnstile', {
        sitekey: '${sk}',
        callback: function (token) {
          window.__state.token = token;
          var c = document.createElement('input'); c.type='hidden'; c.name='cf-response'; c.value=token;
          document.body.appendChild(c); push('CALLBACK token len=' + token.length);
        },
        'error-callback': function (code) {
          window.__state.err = String(code); push('ERROR-CALLBACK ' + code);
        },
        'timeout-callback': function () { push('TIMEOUT-CALLBACK'); },
        'unsupported-callback': function () { push('UNSUPPORTED'); }
      });
      window.__state.rendered = true;
      push('widget rendered id=' + window.__state.widgetId);
    } catch (e) { push('RENDER THROW ' + e.message); window.__state.err = 'throw:' + e.message; }
  };
</script>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onloadTurnstileCallback" async defer></script>
</body></html>`;

(async () => {
  const t0 = Date.now();
  const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(2)}s]`, ...a);

  const { browser } = await connect({
    headless: false,
    turnstile: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--mute-audio"],
    disableXvfb: false
  });

  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();

  page.on("console", (m) => log("CONSOLE", m.type(), m.text().slice(0, 400)));
  page.on("pageerror", (e) => log("PAGEERROR", String(e).slice(0, 300)));
  page.on("requestfailed", (r) => log("REQFAIL", r.url().slice(0, 110), r.failure()?.errorText));

  let served = 0;
  await page.setRequestInterception(true);
  page.on("request", async (req) => {
    try {
      const clean = req.url().split("?")[0].replace(/\/$/, "");
      const target = url.split("?")[0].replace(/\/$/, "");
      if (clean === target && req.resourceType() === "document") {
        served++;
        await req.respond({ status: 200, contentType: "text/html", body: html(siteKey) });
      } else {
        await req.continue();
      }
    } catch {
      try { await req.continue(); } catch {}
    }
  });

  log("goto", url, "| sitekey:", siteKey, "| servedFakeDoc:", served);
  await page.goto(url, { waitUntil: "domcontentloaded" }).catch((e) => log("GOTO ERR", e.message));
  log("page.url:", page.url());

  let st = {};
  const start = Date.now();
  while (Date.now() - start < timeout) {
    st = await page.evaluate(() => window.__state || {}).catch((e) => ({ evalError: e.message }));
    if (st.token) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  const detail = await page.evaluate(() => ({
    msgs: window.__msgs || [],
    iframes: Array.from(document.querySelectorAll("iframe")).map((f) => ({
      src: f.src.slice(0, 220),
      w: f.offsetWidth, h: f.offsetHeight
    })),
    bodyText: (document.body.innerText || "").slice(0, 600),
    widgetHtml: (document.querySelector('.turnstile')?.innerHTML || "").slice(0, 800)
  })).catch((e) => ({ evalError2: e.message }));

  console.log("\n===== STATE =====");
  console.log(JSON.stringify(st, null, 2));
  console.log("===== DETAIL =====");
  console.log(JSON.stringify(detail, null, 2));
  console.log("elapsed:", ((Date.now() - t0) / 1000).toFixed(2) + "s");

  await ctx.close().catch(() => {});
  await browser.close().catch(() => {});
  process.exit(st.token ? 0 : 2);
})();
