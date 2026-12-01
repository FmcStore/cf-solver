#!/usr/bin/env bash
# Watchdog cf-solver: dipanggil systemd timer tiap 2 menit.
# Restart pm2 hanya kalau /health gagal 2x berturut-turut,
# supaya tidak restart saat sedang sibuk membuka browser.
set -u

URL="http://127.0.0.1:9898/health"
STATE="/home/agentuser/.pm2/watchdog.fails"
LOG="/home/agentuser/.pm2/watchdog.log"
PM2="/usr/local/bin/pm2"

mkdir -p "$(dirname "$STATE")"
export HOME=/home/agentuser
export PATH=/usr/local/bin:/usr/bin:/bin

code="$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$URL" 2>/dev/null)"
[ -z "$code" ] && code="000"

if [ "$code" = "200" ]; then
  echo 0 > "$STATE"
  exit 0
fi

fails=$(( $(cat "$STATE" 2>/dev/null || echo 0) + 1 ))
echo "$fails" > "$STATE"

if [ "$fails" -ge 2 ]; then
  if ! pgrep -f "node .*app\.js" >/dev/null 2>&1; then
    "$PM2" start /home/agentuser/solver/ecosystem.config.js >/dev/null 2>&1
  else
    "$PM2" restart cf-solver >/dev/null 2>&1
  fi
  echo "$(date -Is) restarted cf-solver (health=$code, fails=$fails)" >> "$LOG"
  echo 0 > "$STATE"
fi

exit 0
