const express = require("express");
const { TurnstileMin, SolveWafSession, Discover, FetchPage, SolverError } = require("../lib/cfsolver");
const { SitekeyScan } = require("../lib/sitekey");

const router = express.Router();

function sendError(res, error) {
  if (error instanceof SolverError) {
    if (error.code === "BUSY") {
      res.set("Retry-After", "5");
      return res.status(429).json({
        status: false,
        code: "BUSY",
        retryable: true,
        message: error.message,
        hint: "Batas 5 job paralel. Coba lagi setelah beberapa detik."
      });
    }

    if (error.code === "CLIENT_ABORT") {
      return res.status(499).json({ status: false, code: "CLIENT_ABORT", message: error.message });
    }

    if (error.code === "NO_URL" || error.code === "NO_SITEKEY") {
      return res.status(400).json({ status: false, code: error.code, message: error.message });
    }

    return res.status(error.httpStatus || 500).json({
      status: false,
      code: error.code || "SOLVER_ERROR",
      retryable: Boolean(error.retryable),
      message: error.message
    });
  }

  const msg = error?.message || "Internal Server Error";

  if (msg === "Too Many Requests") {
    res.set("Retry-After", "5");
    return res.status(429).json({
      status: false,
      code: "BUSY",
      retryable: true,
      message: "Server busy, please try again later"
    });
  }

  if (msg.includes("Timeout Error")) {
    return res.status(408).json({ status: false, code: "TIMEOUT", retryable: true, message: msg });
  }

  // 4xx, bukan 5xx: Cloudflare Tunnel mengganti body respons 5xx dengan halaman error-nya sendiri
  return res.status(424).json({ status: false, code: "SOLVER_ERROR", retryable: true, message: msg });
}

/* ---------------- Turnstile ---------------- */

async function handleTurnstile(req, res) {
  const url = req.query.url || req.query.link || req.body?.url || req.body?.link;
  const siteKey =
    req.query.sitekey || req.query.siteKey || req.query.key ||
    req.body?.sitekey || req.body?.siteKey || req.body?.key;
  const proxy = req.query.proxy || req.body?.proxy;
  const timeout = req.query.timeout || req.body?.timeout;

  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const started = Date.now();
    const token = await TurnstileMin({ url, siteKey, proxy, timeout, signal: controller.signal });

    return res.status(200).json({
      status: true,
      token,
      elapsedMs: Date.now() - started,
      result: { token, siteKey, url }
    });
  } catch (error) {
    return sendError(res, error);
  }
}

/* ---------------- WAF ---------------- */

async function handleWaf(req, res) {
  const url = req.query.url || req.query.link || req.body?.url || req.body?.link;
  const proxy = req.query.proxy || req.body?.proxy;
  const timeout = req.query.timeout || req.body?.timeout;

  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const started = Date.now();
    const result = await SolveWafSession({ url, proxy, timeout, signal: controller.signal });

    return res.status(200).json({ status: true, elapsedMs: Date.now() - started, result });
  } catch (error) {
    return sendError(res, error);
  }
}

/* ---------------- Discover ---------------- */

async function handleDiscover(req, res) {
  const url = req.query.url || req.query.link || req.body?.url || req.body?.link;
  const proxy = req.query.proxy || req.body?.proxy;
  const timeout = req.query.timeout || req.body?.timeout;

  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const started = Date.now();
    const result = await Discover({ url, proxy, timeout, signal: controller.signal });
    return res.status(200).json({ status: true, elapsedMs: Date.now() - started, result });
  } catch (error) {
    return sendError(res, error);
  }
}

/* ---------------- Fetch page (challenge-aware) ---------------- */

async function handleFetch(req, res) {
  const url = req.query.url || req.query.link || req.body?.url || req.body?.link;
  const proxy = req.query.proxy || req.body?.proxy;
  const timeout = req.query.timeout || req.body?.timeout;

  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const started = Date.now();
    const result = await FetchPage({ url, proxy, timeout, signal: controller.signal });
    return res.status(200).json({ status: true, elapsedMs: Date.now() - started, result });
  } catch (error) {
    return sendError(res, error);
  }
}

router.get("/fetch", handleFetch);
router.post("/fetch", handleFetch);

/* ---------------- Sitekey extractor ---------------- */

function truthy(v, def = false) {
  if (v === undefined || v === null || v === "") return def;
  return /^(1|true|yes|on)$/i.test(String(v));
}

async function handleSitekeyScan(req, res) {
  const url = req.query.url || req.query.link || req.body?.url || req.body?.link;
  const proxy = req.query.proxy || req.body?.proxy;
  const timeout = req.query.timeout || req.body?.timeout;
  const deep = truthy(req.query.deep ?? req.body?.deep, true);
  const probe = truthy(req.query.probe ?? req.body?.probe, false);

  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const started = Date.now();
    const result = await SitekeyScan({
      url,
      proxy,
      timeout,
      deep,
      probe,
      signal: controller.signal
    });

    return res.status(200).json({ status: true, elapsedMs: Date.now() - started, result });
  } catch (error) {
    return sendError(res, error);
  }
}

router.get("/sitekey", handleSitekeyScan);
router.post("/sitekey", handleSitekeyScan);

router.get("/discover", handleDiscover);
router.post("/discover", handleDiscover);

router.get("/turnstilemin", handleTurnstile);
router.post("/turnstilemin", handleTurnstile);
router.get("/turnstile", handleTurnstile);
router.post("/turnstile", handleTurnstile);

router.get("/waf", handleWaf);
router.post("/waf", handleWaf);

router.get("/", (req, res, next) => {
  if (req.query.url && (req.query.sitekey || req.query.siteKey || req.query.key)) {
    return handleTurnstile(req, res);
  }
  if (req.query.url) {
    return handleWaf(req, res);
  }
  next();
});

router.post("/", (req, res, next) => {
  if (req.body?.url && (req.body?.sitekey || req.body?.siteKey || req.body?.key)) {
    return handleTurnstile(req, res);
  }
  if (req.body?.url) {
    return handleWaf(req, res);
  }
  next();
});

module.exports = router;
