/**
 * Sitekey extractor.
 *
 * Finds Turnstile sitekeys used by a website from four independent sources:
 *   1. static HTML      (data-sitekey, turnstile.render({...}), ?render=)
 *   2. JS bundles       (same-origin + CDN scripts, depth 1)
 *   3. runtime browser  (widgets rendered by JS, iframes, network calls)
 *   4. optional probing of common auth paths (/login, /signup, ...)
 */

const {
  createBrowser,
  parseProxy,
  SolverError,
  resetIdleTimer,
  scheduleIdleClose
} = require("./cfsolver");

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";

// Turnstile sitekeys: 0x4 + [A-Za-z0-9_-], typically 21-30 chars total.
const KEY_GLOB = /0x4[A-Za-z0-9_-]{15,45}/g;
const KEY_EXACT = /^0x4[A-Za-z0-9_-]{15,45}$/;

const PROBE_PATHS = ["/login", "/signin", "/sign-in", "/register", "/signup", "/auth", "/account"];

const MAX_SCRIPT_BYTES = 3 * 1024 * 1024;
const MAX_SCRIPTS = 10;

function isSitekey(v) {
  return typeof v === "string" && KEY_EXACT.test(v) && v.length >= 21 && v.length <= 45;
}

/** Pull sitekeys out of arbitrary text (HTML/JS), with the pattern used. */
function extractFromText(text) {
  const found = new Map();

  if (!text || typeof text !== "string") return found;

  const patterns = [
    [/data-sitekey\s*=\s*["']([^"']{18,60})["']/gi, "data-sitekey"],
    [/sitekey\s*[:=]\s*["']([^"']{18,60})["']/gi, "sitekey-attr"],
    [/["']sitekey["']\s*:\s*["']([^"']{18,60})["']/gi, "sitekey-json"],
    [/[?&]render=([A-Za-z0-9_-]{18,60})/g, "render-param"],
    [/challenges\.cloudflare\.com[^"'\\\s]*?([0]x4[A-Za-z0-9_-]{15,45})/g, "cf-request"]
  ];

  for (const [re, label] of patterns) {
    let m;
    while ((m = re.exec(text)) !== null) {
      const key = m[1].trim();
      if (isSitekey(key)) {
        if (!found.has(key)) found.set(key, new Set());
        found.get(key).add(label);
      }
    }
  }

  // fallback: bare tokens anywhere in the payload
  const bare = text.match(KEY_GLOB) || [];
  for (const raw of bare) {
    const key = raw.replace(/[.,;'")\\]}+$/g, "");
    if (isSitekey(key)) {
      if (!found.has(key)) found.set(key, new Set());
      found.get(key).add("text-match");
    }
  }

  return found;
}

function mergeInto(store, map, source, page) {
  for (const [key, labels] of map) {
    if (!store.has(key)) store.set(key, { sitekey: key, sources: new Set(), pages: new Set() });
    const entry = store.get(key);
    entry.sources.add(source);
    for (const l of labels) entry.sources.add(`${source}:${l}`);
    if (page) entry.pages.add(page);
  }
}

/* ------------------------------------------------------------------ *
 * HTTP pass
 * ------------------------------------------------------------------ */

async function fetchText(url, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9"
      },
      redirect: "follow",
      signal: ctrl.signal
    });
    const ct = res.headers.get("content-type") || "";
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.slice(0, MAX_SCRIPT_BYTES).toString("utf8");
    return { ok: res.ok, status: res.status, url: res.url || url, contentType: ct, text, bytes: buf.length };
  } finally {
    clearTimeout(t);
  }
}

function scriptUrls(html, baseUrl) {
  const out = new Set();
  const re = /<script[^>]+src\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      const abs = new URL(m[1], baseUrl).href;
      if (/^https?:/i.test(abs)) out.add(abs);
    } catch {}
  }
  return Array.from(out).slice(0, MAX_SCRIPTS);
}

function sameHostPaths(html, baseUrl) {
  const out = new Set();
  const base = new URL(baseUrl);
  const re = /href\s*=\s*["'](\/[A-Za-z0-9_\-./]*|https?:\/\/[^"']+)["']/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      const abs = new URL(m[1], baseUrl);
      if (abs.host === base.host) out.add(abs.pathname);
    } catch {}
  }
  return Array.from(out);
}

async function httpPass({ url, timeoutMs, deep, probe, log }) {
  const store = new Map();
  const scanned = { pages: [], scripts: 0, errors: [] };

  let main;
  try {
    main = await fetchText(url, timeoutMs);
  } catch (e) {
    scanned.errors.push(`main: ${e.message}`);
    return { store, scanned, finalUrl: url, title: "", bytes: 0 };
  }

  scanned.pages.push({ url: main.url, status: main.status, bytes: main.bytes });
  mergeInto(store, extractFromText(main.text), "html", main.url);

  const title = (main.text.match(/<title[^>]*>([\s\S]{0,200}?)<\/title>/i) || [, ""])[1].trim();

  if (deep) {
    const scripts = scriptUrls(main.text, main.url);
    const results = await Promise.all(
      scripts.map(async (s) => {
        try {
          const r = await fetchText(s, Math.min(timeoutMs, 12000));
          return { url: s, text: r.text };
        } catch (e) {
          return { url: s, error: e.message };
        }
      })
    );
    for (const r of results) {
      if (r.error) {
        scanned.errors.push(`script: ${r.url} (${r.error})`);
        continue;
      }
      scanned.scripts += 1;
      mergeInto(store, extractFromText(r.text), "js", r.url);
    }
  }

  if (probe) {
    const candidates = new Set(PROBE_PATHS);
    for (const p of sameHostPaths(main.text, main.url)) {
      if (/login|signin|sign-in|register|signup|auth|account|checkout|contact/i.test(p)) {
        candidates.add(p);
      }
    }
    const list = Array.from(candidates).slice(0, 10);
    const results = await Promise.all(
      list.map(async (p) => {
        const target = new URL(p, main.url).href;
        try {
          const r = await fetchText(target, Math.min(timeoutMs, 12000));
          return { target, ...r };
        } catch (e) {
          return { target, error: e.message };
        }
      })
    );
    for (const r of results) {
      if (r.error) continue;
      if (r.status >= 400) continue;
      scanned.pages.push({ url: r.url, status: r.status, bytes: r.bytes });
      mergeInto(store, extractFromText(r.text), "probe", r.url);
      if (deep) {
        const subs = scriptUrls(r.text, r.url).slice(0, 4);
        for (const s of subs) {
          try {
            const sr = await fetchText(s, 8000);
            scanned.scripts += 1;
            mergeInto(store, extractFromText(sr.text), "js", s);
          } catch {}
        }
      }
    }
  }

  return { store, scanned, finalUrl: main.url, title, bytes: main.bytes };
}

/* ------------------------------------------------------------------ *
 * Browser pass (runtime-rendered widgets, iframes, network)
 * ------------------------------------------------------------------ */

async function browserPass({ url, proxy, timeoutMs, signal, store, scanned }) {
  let context = null;
  let page = null;

  try {
    const browser = await createBrowser().catch(() => null);
    if (!browser) {
      scanned.errors.push("browser: not available");
      return {};
    }

    const parsedProxy = parseProxy(proxy);
    context = await browser
      .createBrowserContext({
        proxyServer: parsedProxy ? `http://${parsedProxy.host}:${parsedProxy.port}` : undefined
      })
      .catch(() => null);
    if (!context) {
      scanned.errors.push("browser: context failed");
      return {};
    }

    page = await context.newPage();
    if (parsedProxy?.username && parsedProxy?.password) {
      await page.authenticate({ username: parsedProxy.username, password: parsedProxy.password });
    }

    const runtime = new Set();
    page.on("request", (req) => {
      const u = req.url();
      if (!u.includes("challenges.cloudflare.com")) return;
      try {
        const sp = new URL(u).searchParams;
        for (const k of ["sitekey", "k", "render"]) {
          const v = sp.get(k);
          if (isSitekey(v)) runtime.add(v);
        }
        const m = u.match(KEY_GLOB);
        if (m) m.forEach((x) => isSitekey(x) && runtime.add(x));
      } catch {}
    });

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs }).catch(() => {});
    await new Promise((r) => setTimeout(r, 3500));

    if (signal?.aborted) return {};

    const dom = await page
      .evaluate(() => {
        const keys = new Set();
        document.querySelectorAll("[data-sitekey]").forEach((el) => {
          const k = el.getAttribute("data-sitekey");
          if (k) keys.add(k);
        });
        const iframes = Array.from(document.querySelectorAll("iframe"))
          .map((f) => f.src)
          .filter((s) => s.includes("challenges.cloudflare.com"));
        iframes.forEach((s) => {
          try {
            const u = new URL(s);
            for (const k of ["sitekey", "k", "render"]) {
              const v = u.searchParams.get(k);
              if (v) keys.add(v);
            }
          } catch {}
        });
        return {
          title: document.title,
          url: location.href,
          keys: Array.from(keys),
          iframes: iframes.slice(0, 5).map((s) => s.slice(0, 300)),
          hasTurnstileScript: !!document.querySelector('script[src*="turnstile"]')
        };
      })
      .catch(() => ({}));

    for (const k of dom.keys || []) {
      if (isSitekey(k)) {
        if (!store.has(k)) store.set(k, { sitekey: k, sources: new Set(), pages: new Set() });
        store.get(k).sources.add("browser-dom");
        if (dom.url) store.get(k).pages.add(dom.url);
      }
    }
    for (const k of runtime) {
      if (!store.has(k)) store.set(k, { sitekey: k, sources: new Set(), pages: new Set() });
      store.get(k).sources.add("browser-network");
      if (dom.url) store.get(k).pages.add(dom.url);
    }

    const cookies = await page.cookies().catch(() => []);
    const ua = await page.evaluate(() => navigator.userAgent).catch(() => UA);
    const cf = cookies.find((c) => c.name === "cf_clearance");

    return {
      title: dom.title || "",
      finalUrl: dom.url || url,
      iframes: dom.iframes || [],
      turnstileScript: Boolean(dom.hasTurnstileScript),
      cloudflare: {
        protected: Boolean(cf) || /just a moment|attention required/i.test(dom.title || ""),
        cfClearance: cf ? cf.value : undefined,
        cookieCount: cookies.length
      },
      userAgent: ua
    };
  } finally {
    if (page) { try { await page.close().catch(() => {}); } catch {} }
    if (context) { try { await context.close().catch(() => {}); } catch {} }
  }
}

/* ------------------------------------------------------------------ *
 * Orchestrator
 * ------------------------------------------------------------------ */

function confidenceOf(entry) {
  const s = entry.sources;
  if (s.has("browser-network") || s.has("browser-dom")) return "high";
  if (s.has("js") || s.has("html")) return "medium";
  return "low";
}

async function SitekeyScan({ url, proxy, timeout, deep = true, probe = false, signal }) {
  if (!url) throw new SolverError("Missing url parameter", { code: "NO_URL", httpStatus: 400 });

  let normalized = String(url).trim();
  if (!/^https?:\/\//i.test(normalized)) normalized = "https://" + normalized;

  const timeoutMs = Math.min(Math.max(Number(timeout) || 45000, 5000), 180000);

  resetIdleTimer();
  global.activeJobs = (global.activeJobs || 0) + 1;

  const scanned = { pages: [], scripts: 0, errors: [] };

  try {
    // browser hanya dipakai bila tidak lewat proxy HTTP khusus, tetap jalan untuk proxy (browser handle)
    const http = await httpPass({ url: normalized, timeoutMs, deep: deep !== false, probe: !!probe });
    for (const p of http.scanned.pages) scanned.pages.push(p);
    scanned.scripts = http.scanned.scripts;
    scanned.errors.push(...http.scanned.errors);

    const store = http.store;

    const runtime = await browserPass({
      url: normalized,
      proxy,
      timeoutMs,
      signal,
      store,
      scanned
    });

    const keys = Array.from(store.values())
      .map((e) => ({
        sitekey: e.sitekey,
        confidence: confidenceOf(e),
        sources: Array.from(e.sources).sort(),
        seenOn: Array.from(e.pages).slice(0, 5)
      }))
      .sort((a, b) => {
        const rank = { high: 0, medium: 1, low: 2 };
        return rank[a.confidence] - rank[b.confidence] || b.sources.length - a.sources.length;
      });

    return {
      url: normalized,
      finalUrl: runtime.finalUrl || http.finalUrl,
      title: runtime.title || http.title,
      found: keys.length,
      sitekeys: keys,
      best: keys[0] ? keys[0].sitekey : null,
      cloudflare: runtime.cloudflare || { protected: false },
      turnstile: {
        scriptPresent: Boolean(runtime.turnstileScript) || keys.length > 0,
        iframes: runtime.iframes || []
      },
      scanned: {
        httpStatus: scanned.pages[0] ? scanned.pages[0].status : null,
        pagesScanned: scanned.pages.length,
        scriptsScanned: scanned.scripts,
        deep: deep !== false,
        probe: !!probe,
        errors: scanned.errors.slice(0, 6)
      },
      userAgent: runtime.userAgent || UA,
      hint: keys.length
        ? "Pakai field best untuk /turnstile (paling yakin: confidence high)."
        : "Tidak ada sitekey Turnstile ditemukan. Kalau halaman memunculkan challenge Cloudflare, gunakan /waf."
    };
  } finally {
    global.activeJobs = Math.max(0, (global.activeJobs || 1) - 1);
    scheduleIdleClose();
  }
}

module.exports = { SitekeyScan, extractFromText, isSitekey };
