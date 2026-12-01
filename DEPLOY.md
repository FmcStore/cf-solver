# cf-solver

Cloudflare **Turnstile** & **WAF / Managed Challenge** solver — self-hosted, Node + real Chrome, with a web console, documentation page, and a sitekey extractor.

Fork/derivative of [jakisoft/solver](https://github.com/jakisoft/solver) (MIT), heavily extended for production use:
fail-fast error handling, request cancellation, health/metrics, `cf_clearance` sessions, and the `/sitekey` extractor.

## Endpoints

| Method | Path | Params | Description |
|---|---|---|---|
| GET/POST | `/turnstile` | `url*`, `sitekey*`, `proxy`, `timeout` | Solve a Turnstile widget, returns the token |
| GET/POST | `/turnstilemin` | same | Alias of `/turnstile` |
| GET/POST | `/waf` | `url*`, `proxy`, `timeout` | Solve a Cloudflare challenge, returns cookies + `cf_clearance` |
| GET/POST | `/fetch` | `url*`, `proxy`, `timeout` | Solve the challenge **and** return the page/API body from the same browser session |
| GET/POST | `/sitekey` | `url*`, `deep`, `probe`, `proxy`, `timeout` | Find Turnstile sitekeys used by a site (HTML + JS bundles + runtime + login pages) |
| GET/POST | `/discover` | `url*`, `proxy`, `timeout` | Lightweight runtime-only sitekey detection |
| GET | `/health` | — | Service status, queue, memory, job counters |
| GET | `/api` | — | Machine-readable endpoint index |
| GET | `/` | — | Web console (Solver / Sitekey / Docs / Status) |
| GET | `/docs` | — | Documentation |

### Examples

```bash
# Turnstile token
curl -s "http://localhost:9898/turnstile?url=https://example.com&sitekey=0x4AAAAAAA..."

# cf_clearance + cookies
curl -s "http://localhost:9898/waf?url=https://protected.example.com&timeout=90000"

# sitekey extractor (deep scan + login pages)
curl -s "http://localhost:9898/sitekey?url=https://example.com&deep=1&probe=1"
```

### Error model

Every failure returns `{ "status": false, "code": "...", "retryable": bool, "message": "..." }`.

| HTTP | code | Meaning |
|---|---|---|
| 400 | `TURNSTILE_400020` / `110100` | Invalid sitekey (use `/sitekey` to find the real one) |
| 400 | `TURNSTILE_110200` | Hostname not authorized for that widget |
| 400 | `TURNSTILE_400070` | Sitekey disabled |
| 429 | `BUSY` | 5 parallel jobs max, `Retry-After` header set |
| 422 | `TURNSTILE_300*` / `600*` | Challenge failed, one automatic retry already performed |
| 422 | `CF_CHALLENGE_FAILED` | Challenge not passed (IP blocked) — use a residential proxy |
| 424 | `SCRIPT_NOT_LOADED` / `BROWSER_DOWN` | Turnstile script unreachable, or Chrome failed to start |
| 408 | `TIMEOUT` | Token did not appear before the deadline |

> All solver failures stay in the **4xx** range on purpose: Cloudflare Tunnel replaces origin
> 5xx bodies with its own error page, which breaks JSON clients (e.g. `Unexpected token '<'`).

## Requirements

- Linux (Ubuntu 20.04+), Node.js 18+
- Google Chrome or Chromium, `Xvfb`
- ~25 MB RAM idle (browser is closed after 60 s without work), ~250 MB per active job

## Install

```bash
git clone https://github.com/FmcStore/cf-solver.git
cd cf-solver
npm install
PORT=9898 npm start
```

Production (pm2):

```bash
npm i -g pm2
pm2 start app.js --name cf-solver
pm2 save && pm2 startup
```

Docker:

```bash
docker build -t cf-solver .
docker run -d --name cf-solver -p 9898:9898 --restart unless-stopped cf-solver
```

Expose it publicly through a Cloudflare Tunnel (recommended, no open ports):

```yaml
# ~/.cloudflared/config.yml
ingress:
  - hostname: solver.example.com
    service: http://localhost:9898
  - service: http_status:404
```

## Run 24/7

```bash
pm2 start ecosystem.config.js      # autorestart, exp backoff, 900 MB memory cap
pm2 save
sudo cp deploy/cf-solver-watchdog.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now cf-solver-watchdog.timer
pm2 install pm2-logrotate && pm2 set pm2-logrotate:max_size 10M && pm2 set pm2-logrotate:retain 5
```

Three layers keep it up: pm2 `autorestart` (crashes), `pm2-agentuser.service` (boot), and the
systemd watchdog timer that restarts it when `/health` fails twice in a row (2-minute interval).

## Notes

- `cf_clearance` is bound to the **IP + User-Agent** that solved it; reuse `result.userAgent` together with the cookies.
- Max **5** parallel browser contexts, 60 s default timeout, idle browser auto-close after 60 s.
- No built-in authentication — put it behind a tunnel, reverse proxy auth, or API gateway if it is publicly reachable.
- Use only on sites you are authorized to access.

## License

MIT. Original work by [jakisoft](https://github.com/jakisoft/solver).
