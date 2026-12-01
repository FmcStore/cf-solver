const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
const { connect } = require("puppeteer-real-browser");

if (!global.timeOut) global.timeOut = 60000;
if (!global.browserLimit) global.browserLimit = 5;
if (!global.browserLength) global.browserLength = 0;
if (!global.activeJobs) global.activeJobs = 0;

const IDLE_CLOSE_TIMEOUT_MS = 60000;

/* ------------------------------------------------------------------ *
 * Error model
 * ------------------------------------------------------------------ */

class SolverError extends Error {
  constructor(message, { code, retryable = false, httpStatus = 500 } = {}) {
    super(message);
    this.name = "SolverError";
    this.code = code;
    this.retryable = retryable;
    this.httpStatus = httpStatus;
  }
}

// https://developers.cloudflare.com/turnstile/troubleshooting/client-side-errors/error-codes/
const TURNSTILE_ERRORS = {
  "110100": "Invalid sitekey",
  "110110": "Sitekey not found",
  "110200": "Domain not authorized for this sitekey",
  "110600": "Challenge timed out",
  "110620": "Interaction timed out (widget needs a click)",
  "200100": "Clock or cache problem",
  "200500": "Turnstile iframe failed to load (challenges.cloudflare.com blocked?)",
  "400020": "Invalid sitekey",
  "400021": "Sitekey domain mismatch",
  "400070": "Sitekey disabled",
  "400080": "Invalid widget size"
};

function turnstileErrorInfo(rawCode) {
  const code = String(rawCode || "");
  const retryableFamily = code.startsWith("300") || code.startsWith("600");
  let desc = TURNSTILE_ERRORS[code];

  if (!desc) {
    desc = retryableFamily
      ? "Challenge failed (bot behaviour detected)"
      : "Unknown Turnstile error";
  }

  const retryable = retryableFamily || code === "110600" || code === "200500";
  return {
    code,
    desc,
    retryable,
    httpStatus: retryableFamily ? 422 : retryable ? 408 : 400
  };
}

/* ------------------------------------------------------------------ *
 * housekeeping
 * ------------------------------------------------------------------ */

function ensureSnapTmp() {
  if (process.platform !== "linux") return;
  try {
    const base = "/tmp/snap-private-tmp";
    const sub = path.join(base, "snap.chromium");
    const tmp = path.join(sub, "tmp");

    if (!fs.existsSync(base)) fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    else {
      try { fs.chmodSync(base, 0o700); } catch {}
    }

    if (!fs.existsSync(sub)) fs.mkdirSync(sub, { recursive: true, mode: 0o700 });
    else {
      try { fs.chmodSync(sub, 0o700); } catch {}
    }

    if (!fs.existsSync(tmp)) fs.mkdirSync(tmp, { recursive: true, mode: 0o1777 });
    else {
      try { fs.chmodSync(tmp, 0o1777); } catch {}
    }

    const mntFile = "/run/snapd/ns/chromium.mnt";
    if (fs.existsSync(mntFile)) {
      try {
        const testFile = path.join(tmp, `.test_${Date.now()}`);
        fs.writeFileSync(testFile, "1");
        fs.unlinkSync(testFile);
      } catch {
        try { execSync("umount -l /run/snapd/ns/chromium.mnt 2>/dev/null", { stdio: "ignore" }); } catch {}
        try { fs.unlinkSync(mntFile); } catch {}
        try { fs.unlinkSync("/run/snapd/ns/snap.chromium.fstab"); } catch {}
        try { fs.unlinkSync("/run/snapd/ns/snap.chromium.info"); } catch {}
      }
    }
  } catch {}
}

function killZombieBrowsers() {
  if (process.platform !== "linux") return;
  try {
    execSync("pkill -9 -f 'Xvfb :1' 2>/dev/null", { stdio: "ignore" });
  } catch {}
}

function resetIdleTimer() {
  if (global.idleCloseTimer) {
    clearTimeout(global.idleCloseTimer);
    global.idleCloseTimer = undefined;
  }
}

function scheduleIdleClose() {
  resetIdleTimer();
  if ((global.activeJobs || 0) <= 0) {
    global.idleCloseTimer = setTimeout(async () => {
      if ((global.activeJobs || 0) <= 0 && global.browser) {
        await closeBrowser().catch(() => {});
      }
    }, IDLE_CLOSE_TIMEOUT_MS);
  }
}

async function closeBrowser() {
  resetIdleTimer();
  const currentBrowser = global.browser;
  global.browser = null;
  global.browserPromise = null;
  global.browserLength = 0;

  if (currentBrowser) {
    try {
      if (typeof currentBrowser.close === "function") {
        await currentBrowser.close().catch(() => {});
      }
    } catch {}
  }
  killZombieBrowsers();
}

if (typeof window === "undefined") {
  const handleExit = () => {
    try {
      if (global.browser) {
        global.browser.close().catch(() => {});
        global.browser = null;
      }
    } catch {}
    killZombieBrowsers();
  };
  process.once("SIGTERM", handleExit);
  process.once("SIGINT", handleExit);
  process.once("exit", handleExit);
}

/* ------------------------------------------------------------------ *
 * browser
 * ------------------------------------------------------------------ */

async function createBrowser() {
  resetIdleTimer();
  ensureSnapTmp();

  if (global.browser && global.browser.isConnected && global.browser.isConnected()) {
    return global.browser;
  }
  if (global.browserPromise) return global.browserPromise;

  global.browserPromise = (async () => {
    try {
      global.browser = null;
      const { browser } = await connect({
        headless: false,
        turnstile: true,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
          "--disable-features=ProcessSingleton",
          "--disable-gpu",
          "--disable-software-rasterizer",
          "--disable-background-networking",
          "--disable-background-timer-throttling",
          "--disable-backgrounding-occluded-windows",
          "--disable-breakpad",
          "--disable-client-side-phishing-detection",
          "--disable-component-update",
          "--disable-default-apps",
          "--disable-extensions",
          "--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider,CalculateNativeWinOcclusion,InterestFeedContentSuggestions,CertificateTransparencyComponentUpdater,AutofillServerCommunication,PrivacySandboxSettings4,RenderDocument",
          "--disable-hang-monitor",
          "--disable-ipc-flooding-protection",
          "--disable-popup-blocking",
          "--disable-prompt-on-repost",
          "--disable-renderer-backgrounding",
          "--disable-sync",
          "--force-color-profile=srgb",
          "--metrics-recording-only",
          "--no-first-run",
          "--mute-audio",
          "--disk-cache-size=10485760",
          "--media-cache-size=10485760",
          "--js-flags=--max-old-space-size=128"
        ],
        connectOption: {
          defaultViewport: null
        },
        disableXvfb: false
      });

      global.browser = browser;

      browser.on("disconnected", () => {
        global.browser = null;
        global.browserPromise = null;
        global.browserLength = 0;
      });

      return browser;
    } catch {
      global.browser = null;
      global.browserPromise = null;
      global.browserLength = 0;
      return null;
    }
  })();

  return global.browserPromise;
}

function parseProxy(proxy) {
  if (!proxy) return undefined;
  if (typeof proxy === "object" && proxy.host && proxy.port) {
    return proxy;
  }
  if (typeof proxy === "string" && proxy.trim()) {
    try {
      const parsedUrl = new URL(proxy.startsWith("http") ? proxy : `http://${proxy}`);
      return {
        host: parsedUrl.hostname,
        port: parsedUrl.port || "80",
        username: parsedUrl.username || undefined,
        password: parsedUrl.password || undefined
      };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function abortError() {
  return new SolverError("Client closed request", {
    code: "CLIENT_ABORT",
    retryable: true,
    httpStatus: 499
  });
}

function guard(signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((_, reject) => {
    if (!signal) return;
    signal.addEventListener("abort", () => reject(abortError()), { once: true });
  });
}

function slotTaken() {
  return (global.browserLength || 0) >= (global.browserLimit || 5);
}

function busyError() {
  return new SolverError("Server busy, please try again later", {
    code: "BUSY",
    retryable: true,
    httpStatus: 429
  });
}

function normalizeTimeout(timeout) {
  const t = Number(timeout) || global.timeOut || 60000;
  return Math.min(Math.max(t, 5000), 180000);
}

/**
 * Halaman tiruan untuk merender widget Turnstile.
 * Status widget disimpan di window.__cfs_state supaya kegagalan
 * (sitekey invalid, domain tidak terdaftar, dll) terdeteksi < 2 detik
 * alih-alih menggantung sampai timeout.
 */
function turnstilePageHtml(siteKey) {
  const key = String(siteKey).replace(/[^\w.-]/g, "");
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title></title></head>
<body>
<div class="turnstile"></div>
<script>
  window.__cfs_state = { rendered:false, token:null, err:null, errCount:0, loaded:false };
  window.onloadTurnstileCallback = function () {
    window.__cfs_state.loaded = true;
    try {
      turnstile.render('.turnstile', {
        sitekey: '${key}',
        callback: function (token) {
          window.__cfs_state.token = token;
          var c = document.createElement('input');
          c.type = 'hidden'; c.name = 'cf-response'; c.value = token;
          document.body.appendChild(c);
        },
        'error-callback': function (code) {
          window.__cfs_state.errCount = (window.__cfs_state.errCount || 0) + 1;
          if (!window.__cfs_state.err) window.__cfs_state.err = String(code);
        },
        'timeout-callback': function () {},
        'unsupported-callback': function () {
          if (!window.__cfs_state.err) window.__cfs_state.err = 'unsupported';
        }
      });
      window.__cfs_state.rendered = true;
    } catch (e) {
      window.__cfs_state.err = 'render-throw:' + e.message;
    }
  };
</script>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onloadTurnstileCallback" async defer></script>
</body></html>`;
}

/* ------------------------------------------------------------------ *
 * Turnstile — satu percobaan
 * ------------------------------------------------------------------ */

async function turnstileAttempt({ url, siteKey, proxy, timeoutLimit, signal }) {
  let context = null;
  let page = null;

  try {
    let browserInstance = global.browser;
    if (!browserInstance || !browserInstance.isConnected || !browserInstance.isConnected()) {
      browserInstance = await createBrowser().catch(() => null);
    }
    if (!browserInstance) {
      throw new SolverError("Browser not initialized", {
        code: "BROWSER_DOWN",
        retryable: true,
        httpStatus: 424
      });
    }

    const parsedProxy = parseProxy(proxy);
    context = await browserInstance
      .createBrowserContext({
        proxyServer: parsedProxy ? `http://${parsedProxy.host}:${parsedProxy.port}` : undefined
      })
      .catch(() => null);

    if (!context) {
      throw new SolverError("Failed to create browser context", {
        code: "CONTEXT_FAILED",
        retryable: true,
        httpStatus: 424
      });
    }

    const solve = (async () => {
      page = await context.newPage();

      if (parsedProxy?.username && parsedProxy?.password) {
        await page.authenticate({ username: parsedProxy.username, password: parsedProxy.password });
      }

      await page.setRequestInterception(true);

      const html = turnstilePageHtml(siteKey);
      page.on("request", async (request) => {
        try {
          const reqUrl = request.url();
          const resType = request.resourceType();
          const cleanReqUrl = reqUrl.split("?")[0].replace(/\/$/, "");
          const cleanTargetUrl = url.split("?")[0].replace(/\/$/, "");

          if ((cleanReqUrl === cleanTargetUrl || [url, url + "/"].includes(reqUrl)) && resType === "document") {
            await request.respond({ status: 200, contentType: "text/html", body: html });
          } else {
            await request.continue();
          }
        } catch {
          try { await request.continue().catch(() => {}); } catch {}
        }
      });

      await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutLimit });

      const startTime = Date.now();
      let firstErr = null;
      let errSince = 0;

      while (Date.now() - startTime < timeoutLimit) {
        if (signal?.aborted) throw abortError();

        const st = await page
          .evaluate(() => {
            const s = window.__cfs_state || {};
            const a = document.querySelector('[name="cf-response"]');
            const b = document.querySelector('[name="cf-turnstile-response"]');
            const tok =
              (a && a.value && a.value.length > 10 ? a.value : null) ||
              (b && b.value && b.value.length > 10 ? b.value : null);
            return {
              token: tok || s.token || null,
              err: s.err || null,
              loaded: !!s.loaded
            };
          })
          .catch(() => null);

        if (st) {
          if (st.token && st.token.length > 10) return st.token;

          if (st.err) {
            // beri jeda singkat: sebagian error bersifat sementara dan widget retry sendiri
            if (!firstErr) {
              firstErr = st.err;
              errSince = Date.now();
            } else if (Date.now() - errSince > 1500) {
              const info = turnstileErrorInfo(firstErr);
              throw new SolverError(`Turnstile error ${info.code}: ${info.desc}`, {
                code: `TURNSTILE_${info.code}`,
                retryable: info.retryable,
                httpStatus: info.httpStatus
              });
            }
          } else {
            firstErr = null;
          }

          if (!st.loaded && Date.now() - startTime > 15000) {
            throw new SolverError(
              "Turnstile script did not load (challenges.cloudflare.com unreachable?)",
              { code: "SCRIPT_NOT_LOADED", retryable: true, httpStatus: 424 }
            );
          }
        }

        await sleep(150);
      }

      throw new SolverError("Timeout Error waiting for Turnstile token", {
        code: "TIMEOUT",
        retryable: true,
        httpStatus: 408
      });
    })();

    return await Promise.race([solve, guard(signal)]);
  } finally {
    if (page) {
      try { await page.close().catch(() => {}); } catch {}
    }
    if (context) {
      try { await context.close().catch(() => {}); } catch {}
    }
  }
}

async function TurnstileMin({ url, proxy, siteKey, timeout, signal }) {
  if (!url) throw new SolverError("Missing url parameter", { code: "NO_URL", httpStatus: 400 });
  if (!siteKey) throw new SolverError("Missing siteKey parameter", { code: "NO_SITEKEY", httpStatus: 400 });
  if (slotTaken()) throw busyError();

  resetIdleTimer();
  global.activeJobs = (global.activeJobs || 0) + 1;
  global.browserLength = (global.browserLength || 0) + 1;

  const timeoutLimit = normalizeTimeout(timeout);

  try {
    try {
      return await turnstileAttempt({ url, siteKey, proxy, timeoutLimit, signal });
    } catch (err) {
      const retryableNow =
        err instanceof SolverError &&
        err.retryable &&
        err.code !== "CLIENT_ABORT" &&
        !signal?.aborted &&
        (err.code === "TIMEOUT" ||
          err.code === "SCRIPT_NOT_LOADED" ||
          err.code === "TURNSTILE_110600" ||
          err.code === "TURNSTILE_200500" ||
          err.code.startsWith("TURNSTILE_300") ||
          err.code.startsWith("TURNSTILE_600"));

      if (retryableNow) {
        await sleep(600);
        return await turnstileAttempt({
          url,
          siteKey,
          proxy,
          timeoutLimit: Math.min(timeoutLimit, 45000),
          signal
        });
      }
      throw err;
    }
  } finally {
    global.browserLength = Math.max(0, (global.browserLength || 1) - 1);
    global.activeJobs = Math.max(0, (global.activeJobs || 1) - 1);
    scheduleIdleClose();
  }
}

/* ------------------------------------------------------------------ *
 * WAF / cf_clearance
 * ------------------------------------------------------------------ */

async function SolveWafSession({ url, proxy, timeout, signal }) {
  if (!url) throw new SolverError("Missing url parameter", { code: "NO_URL", httpStatus: 400 });
  if (slotTaken()) throw busyError();

  resetIdleTimer();
  global.activeJobs = (global.activeJobs || 0) + 1;
  global.browserLength = (global.browserLength || 0) + 1;

  let context = null;
  let page = null;

  const timeoutLimit = normalizeTimeout(timeout);

  try {
    let browserInstance = global.browser;
    if (!browserInstance || !browserInstance.isConnected || !browserInstance.isConnected()) {
      browserInstance = await createBrowser().catch(() => null);
    }

    if (!browserInstance) {
      throw new SolverError("Browser not initialized", {
        code: "BROWSER_DOWN",
        retryable: true,
        httpStatus: 424
      });
    }

    const parsedProxy = parseProxy(proxy);

    context = await browserInstance
      .createBrowserContext({
        proxyServer: parsedProxy ? `http://${parsedProxy.host}:${parsedProxy.port}` : undefined
      })
      .catch(() => null);

    if (!context) {
      throw new SolverError("Failed to create browser context", {
        code: "CONTEXT_FAILED",
        retryable: true,
        httpStatus: 424
      });
    }

    const solve = (async () => {
      page = await context.newPage();

      if (parsedProxy?.username && parsedProxy?.password) {
        await page.authenticate({ username: parsedProxy.username, password: parsedProxy.password });
      }

      await page.setRequestInterception(true);
      page.on("request", (req) => {
        try {
          const resourceType = req.resourceType();
          if (["image", "media", "font"].includes(resourceType)) {
            req.abort();
          } else {
            req.continue();
          }
        } catch {
          try { req.continue().catch(() => {}); } catch {}
        }
      });

      await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutLimit });

      const startTime = Date.now();
      let cookies = [];
      let cfClearance = "";
      let title = "";
      let userAgent = "";

      while (Date.now() - startTime < timeoutLimit - 3000) {
        if (signal?.aborted) throw abortError();

        cookies = await page.cookies();
        const cfCookie = cookies.find((c) => c.name === "cf_clearance");
        title = await page.title().catch(() => "");
        userAgent = await page.evaluate(() => navigator.userAgent).catch(() => "");

        if (cfCookie && cfCookie.value) {
          cfClearance = cfCookie.value;
          break;
        }

        if (
          !title.toLowerCase().includes("just a moment") &&
          !title.toLowerCase().includes("attention required") &&
          !title.toLowerCase().includes("cloudflare")
        ) {
          if (cookies.length > 0) break;
        }

        await sleep(600);
      }

      const challengeSig = /just a moment|attention required|checking your browser|cf-mitigated|challenge-platform/i;
      const challenged =
        challengeSig.test(title || "") ||
        (res.status === 403 && challengeSig.test(bodyText || ""));

      return {
        url,
        title,
        userAgent,
        cookies,
        cfClearance: cfClearance || undefined,
        solved: !challenged,
        challenged
      };
    })();

    return await Promise.race([solve, guard(signal)]);
  } finally {
    if (page) {
      try { await page.close().catch(() => {}); } catch {}
    }
    if (context) {
      try { await context.close().catch(() => {}); } catch {}
    }
    global.browserLength = Math.max(0, (global.browserLength || 1) - 1);
    global.activeJobs = Math.max(0, (global.activeJobs || 1) - 1);
    scheduleIdleClose();
  }
}

/* ------------------------------------------------------------------ *
 * Discover — cari sitekey Turnstile yang benar di sebuah halaman
 * ------------------------------------------------------------------ */

async function Discover({ url, proxy, timeout, signal }) {
  if (!url) throw new SolverError("Missing url parameter", { code: "NO_URL", httpStatus: 400 });
  if (slotTaken()) throw busyError();

  resetIdleTimer();
  global.activeJobs = (global.activeJobs || 0) + 1;
  global.browserLength = (global.browserLength || 0) + 1;

  let context = null;
  let page = null;
  const timeoutLimit = normalizeTimeout(timeout || 30000);

  try {
    let browserInstance = global.browser;
    if (!browserInstance || !browserInstance.isConnected || !browserInstance.isConnected()) {
      browserInstance = await createBrowser().catch(() => null);
    }
    if (!browserInstance) {
      throw new SolverError("Browser not initialized", {
        code: "BROWSER_DOWN",
        retryable: true,
        httpStatus: 424
      });
    }

    const parsedProxy = parseProxy(proxy);
    context = await browserInstance
      .createBrowserContext({
        proxyServer: parsedProxy ? `http://${parsedProxy.host}:${parsedProxy.port}` : undefined
      })
      .catch(() => null);
    if (!context) {
      throw new SolverError("Failed to create browser context", {
        code: "CONTEXT_FAILED",
        retryable: true,
        httpStatus: 424
      });
    }

    const run = (async () => {
      page = await context.newPage();
      if (parsedProxy?.username && parsedProxy?.password) {
        await page.authenticate({ username: parsedProxy.username, password: parsedProxy.password });
      }

      const hits = new Set();
      page.on("request", (req) => {
        const u = req.url();
        if (u.includes("challenges.cloudflare.com")) {
          try {
            const p = new URL(u).searchParams;
            ["sitekey", "k", "render"].forEach((k) => {
              const v = p.get(k);
              if (v && /^0x4[A-Za-z0-9_-]{10,}$/.test(v)) hits.add(v);
            });
            const m = u.match(/0x4[A-Za-z0-9_-]{10,}/);
            if (m) hits.add(m[0]);
          } catch {}
        }
      });

      await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutLimit });
      await sleep(4000);

      const dom = await page
        .evaluate(() => {
          const keys = new Set();
          document.querySelectorAll("[data-sitekey]").forEach((el) => {
            const k = el.getAttribute("data-sitekey");
            if (k && k.startsWith("0x4")) keys.add(k);
          });
          document.querySelectorAll(".cf-turnstile").forEach((el) => {
            const k = el.getAttribute("data-sitekey");
            if (k && k.startsWith("0x4")) keys.add(k);
          });
          const iframes = Array.from(document.querySelectorAll("iframe"))
            .map((f) => f.src)
            .filter((s) => s.includes("challenges.cloudflare.com"));
          return {
            title: document.title,
            url: location.href,
            status: document.readyState,
            siteKeysFromDom: Array.from(keys),
            turnstileIframes: iframes.slice(0, 5).map((s) => s.slice(0, 260)),
            hasTurnstileScript: !!document.querySelector('script[src*="turnstile"]')
          };
        })
        .catch(() => ({}));

      const cookies = await page.cookies().catch(() => []);
      const ua = await page.evaluate(() => navigator.userAgent).catch(() => "");
      const cf = cookies.find((c) => c.name === "cf_clearance");

      const sitekeys = Array.from(new Set([...(dom.siteKeysFromDom || []), ...hits]));

      return {
        url,
        finalUrl: dom.url,
        title: dom.title,
        turnstile: {
          detected: sitekeys.length > 0 || Boolean(dom.hasTurnstileScript) || (dom.turnstileIframes || []).length > 0,
          sitekeys,
          scriptPresent: Boolean(dom.hasTurnstileScript),
          iframes: dom.turnstileIframes || []
        },
        cloudflare: {
          protected: Boolean(cf) || /just a moment|attention required/i.test(dom.title || ""),
          cfClearance: cf ? cf.value : undefined,
          cookieCount: cookies.length
        },
        userAgent: ua,
        hint: sitekeys.length
          ? "Pakai salah satu sitekeys di atas untuk endpoint /turnstile."
          : "Tidak ada widget Turnstile di halaman ini. Kalau halaman menampilkan challenge Cloudflare, pakai endpoint /waf."
      };
    })();

    return await Promise.race([run, guard(signal)]);
  } finally {
    if (page) {
      try { await page.close().catch(() => {}); } catch {}
    }
    if (context) {
      try { await context.close().catch(() => {}); } catch {}
    }
    global.browserLength = Math.max(0, (global.browserLength || 1) - 1);
    global.activeJobs = Math.max(0, (global.activeJobs || 1) - 1);
    scheduleIdleClose();
  }
}

/* ------------------------------------------------------------------ *
 * FetchPage — ambil isi halaman/API setelah challenge dipecahkan,
 * semuanya di dalam satu sesi browser (IP + TLS + UA sama dengan
 * yang menyelesaikan challenge, jadi cf_clearance tetap valid).
 * ------------------------------------------------------------------ */

async function FetchPage({ url, proxy, timeout, signal }) {
  if (!url) throw new SolverError("Missing url parameter", { code: "NO_URL", httpStatus: 400 });
  if (slotTaken()) throw busyError();

  resetIdleTimer();
  global.activeJobs = (global.activeJobs || 0) + 1;
  global.browserLength = (global.browserLength || 0) + 1;

  let context = null;
  let page = null;
  const timeoutLimit = normalizeTimeout(timeout);

  try {
    let browserInstance = global.browser;
    if (!browserInstance || !browserInstance.isConnected || !browserInstance.isConnected()) {
      browserInstance = await createBrowser().catch(() => null);
    }
    if (!browserInstance) {
      throw new SolverError("Browser not initialized", {
        code: "BROWSER_DOWN",
        retryable: true,
        httpStatus: 424
      });
    }

    const parsedProxy = parseProxy(proxy);
    context = await browserInstance
      .createBrowserContext({
        proxyServer: parsedProxy ? `http://${parsedProxy.host}:${parsedProxy.port}` : undefined
      })
      .catch(() => null);

    if (!context) {
      throw new SolverError("Failed to create browser context", {
        code: "CONTEXT_FAILED",
        retryable: true,
        httpStatus: 424
      });
    }

    const run = (async () => {
      page = await context.newPage();
      if (parsedProxy?.username && parsedProxy?.password) {
        await page.authenticate({ username: parsedProxy.username, password: parsedProxy.password });
      }

      let navStatus = null;
      let navCt = "";
      page.on("response", (r) => {
        try {
          if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) {
            navStatus = r.status();
            navCt = r.headers()["content-type"] || "";
          }
        } catch {}
      });

      await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutLimit });

      // tunggu challenge Cloudflare selesai
      const started = Date.now();
      let title = "";
      let cfClearance = "";
      while (Date.now() - started < timeoutLimit) {
        if (signal?.aborted) throw abortError();
        const cookies = await page.cookies().catch(() => []);
        const cf = cookies.find((c) => c.name === "cf_clearance");
        title = await page.title().catch(() => "");
        if (cf && cf.value) cfClearance = cf.value;

        const challenged = /just a moment|attention required|checking your browser/i.test(title);
        if (!challenged && cfClearance) break;
        if (!challenged && Date.now() - started > 2500) break;
        await sleep(500);
      }

      // ambil isi halaman apa adanya dari dalam browser (bukan curl baru)
      const res = await page.evaluate(async (target) => {
        try {
          const r = await fetch(target, { credentials: "include", redirect: "follow" });
          const text = await r.text();
          return {
            ok: r.ok,
            status: r.status,
            contentType: r.headers.get("content-type") || "",
            body: text.slice(0, 200000),
            bytes: text.length,
            finalUrl: r.url
          };
        } catch (e) {
          return { error: e.message };
        }
      }, url);

      let bodyText = res.body || "";
      if (res.error || !bodyText) {
        // fetch() bisa gagal karena CORS; ambil teks dokumen seperti yang dirender browser
        const rendered = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
        bodyText = rendered || (await page.content().catch(() => ""));
      }

      const cookies = await page.cookies().catch(() => []);
      const userAgent = await page.evaluate(() => navigator.userAgent).catch(() => "");

      let json = null;
      const ct = (res.contentType || "").toLowerCase();
      if (ct.includes("json") || /^\s*[[{]/.test(bodyText)) {
        try { json = JSON.parse(bodyText); } catch {}
      }

      const challengeSig = /just a moment|attention required|checking your browser|cf-mitigated|challenge-platform/i;
      const challenged =
        challengeSig.test(title || "") ||
        (res.status === 403 && challengeSig.test(bodyText || ""));
      if (challenged && (!res.status || res.status === 403)) {
        throw new SolverError(
          "Cloudflare challenge not passed (still: " + (title || "challenge page") + "). " +
            "IP server kemungkinan diblok/di-challenge — coba lewat proxy residensial.",
          { code: "CF_CHALLENGE_FAILED", retryable: true, httpStatus: 422 }
        );
      }

      return {
        url,
        finalUrl: res.finalUrl || url,
        title,
        httpStatus: res.status ?? navStatus ?? null,
        contentType: res.contentType || navCt || "",
        bytes: res.bytes ?? bodyText.length,
        solved: !challenged,
        cfClearance: cfClearance || undefined,
        cookies,
        userAgent,
        json,
        body: json ? undefined : bodyText.slice(0, 50000)
      };
    })();

    return await Promise.race([run, guard(signal)]);
  } finally {
    if (page) {
      try { await page.close().catch(() => {}); } catch {}
    }
    if (context) {
      try { await context.close().catch(() => {}); } catch {}
    }
    global.browserLength = Math.max(0, (global.browserLength || 1) - 1);
    global.activeJobs = Math.max(0, (global.activeJobs || 1) - 1);
    scheduleIdleClose();
  }
}

module.exports = {
  TurnstileMin,
  SolveWafSession,
  Discover,
  FetchPage,
  createBrowser,
  closeBrowser,
  parseProxy,
  resetIdleTimer,
  scheduleIdleClose,
  ensureSnapTmp,
  killZombieBrowsers,
  SolverError,
  turnstileErrorInfo,
  TURNSTILE_ERRORS
};
