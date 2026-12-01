const path = require("path");
const express = require("express");
const chalk = require("chalk");
const morgan = require("morgan");

const cfsolver = require("./api/cfsolver");
const pkg = require("./package.json");

const app = express();
const port = process.env.PORT || 9898;

const stats = { started: Date.now(), total: 0, failed: 0, lastAt: null };

app.use(express.json({ limit: "256kb" }));
app.use(express.urlencoded({ extended: true }));
app.set("json spaces", 2);
app.use(morgan("dev"));

// hitung job turnstile / waf yang lewat
app.use((req, res, next) => {
  const isJob =
    (req.path.startsWith("/turnstile") ||
      req.path.startsWith("/waf") ||
      req.path === "/") &&
    (req.query.url || req.body?.url);

  if (!isJob) return next();

  res.on("finish", () => {
    stats.total += 1;
    stats.lastAt = new Date().toISOString();
    if (res.statusCode >= 400) stats.failed += 1;
  });
  next();
});

app.get("/health", (req, res) => {
  const mem = process.memoryUsage();
  res.json({
    status: "ok",
    name: pkg.name,
    version: pkg.version,
    uptime: Number((Date.now() - stats.started) / 1000),
    time: new Date().toISOString(),
    browser: {
      alive: Boolean(
        global.browser && global.browser.isConnected && global.browser.isConnected()
      ),
      queue: global.browserLength || 0,
      limit: global.browserLimit || 5,
      idleTimeoutMs: 60000
    },
    jobs: { total: stats.total, failed: stats.failed, lastAt: stats.lastAt },
    memory: {
      rss: Number((mem.rss / 1048576).toFixed(1)),
      heapUsed: Number((mem.heapUsed / 1048576).toFixed(1))
    }
  });
});

app.get("/api", (req, res) => {
  res.json({
    name: pkg.name,
    version: pkg.version,
    endpoints: [
      { method: "GET|POST", path: "/turnstile", params: "url*, sitekey*, proxy", desc: "Turnstile token" },
      { method: "GET|POST", path: "/turnstilemin", params: "url*, sitekey*, proxy", desc: "alias Turnstile" },
      { method: "GET|POST", path: "/waf", params: "url*, proxy, timeout", desc: "cf_clearance + cookies" },
      { method: "GET|POST", path: "/fetch", params: "url*, proxy, timeout", desc: "solve lalu ambil isi halaman (sesi sama)" },
      { method: "GET|POST", path: "/sitekey", params: "url*, deep, probe, proxy, timeout", desc: "ambil sitekey Turnstile dari situs" },
      { method: "GET|POST", path: "/discover", params: "url*, proxy, timeout", desc: "deteksi sitekey Turnstile di halaman" },
      { method: "GET", path: "/health", params: "-", desc: "status service" },
      { method: "GET", path: "/docs", params: "-", desc: "dokumentasi" }
    ]
  });
});

app.get("/docs", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

app.use("/cfsolver", cfsolver);
app.use("/waf", cfsolver);
app.use("/", cfsolver);

app.listen(port, () => {
  console.clear();
  const line = chalk.gray("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  const title = chalk.bold.greenBright("SERVER STARTED SUCCESSFULLY");
  const info = [
    `${chalk.bold.cyan("Port")}   : ${chalk.bold.white(port)}`,
    `${chalk.bold.cyan("Local")}  : ${chalk.bold.white(`http://localhost:${port}`)}`,
    `${chalk.bold.cyan("UI")}     : ${chalk.bold.white(`http://localhost:${port}/`)}`,
    `${chalk.bold.cyan("Public")} : ${
      process.env.DOMAIN
        ? chalk.bold.white(`https://${process.env.DOMAIN}`)
        : chalk.bold.white("https://solver.marxg.us.ci")
    }`
  ].join("\n");

  console.log(`\n${line}\n${title}\n\n${info}\n${line}\n`);
});
