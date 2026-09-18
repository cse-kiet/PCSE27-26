#!/usr/bin/env bash
#
# watch-stats.sh — live view of the load generator's client-visible outcomes.
#
# Renders GET /stats, which records the HTTP status and duration of every
# request the in-cluster client made. This is the "did the user notice" side of
# the experiment, as opposed to the gate's own view of the system.
#
# Usage:
#   kubectl port-forward svc/loadgen 3005:3005 &
#   bash scripts/watch-stats.sh [port] [interval-seconds]
#
set -uo pipefail

PORT="${1:-3005}"
INTERVAL="${2:-5}"
URL="http://localhost:${PORT}/stats"

FMT="$(mktemp)"
trap 'rm -f "$FMT"' EXIT

# Written via a quoted heredoc so the Python is taken verbatim: no shell
# expansion, and no quoting hazards from embedding it in python3 -c.
cat > "$FMT" <<'PY'
import json, os, sys, time
from datetime import datetime

try:
    d = json.load(sys.stdin)
except Exception:
    print()
    print("  (no parsable data yet)")
    raise SystemExit

# The heredoc is quoted so nothing is expanded by the shell; the URL arrives
# through the environment instead.
url = os.environ.get("LOADGEN_URL", "")

G, Y, R, D, B, X = "\033[32m", "\033[33m", "\033[31m", "\033[2m", "\033[1m", "\033[0m"


def colour(rate):
    if rate is None:
        return D
    if rate < 10:
        return G
    if rate < 40:
        return Y
    return R


def num(v, suffix=""):
    return f"{v}{suffix}" if v is not None else "n/a"


def age_seconds(value):
    """Seconds since a timestamp that may be ISO-8601 or epoch millis.

    The load generator emits `new Date().toISOString()`, but accept a number
    too so the view survives either shape.
    """
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return max(0.0, time.time() - value / 1000.0)
    try:
        return max(0.0, time.time() - datetime.fromisoformat(
            str(value).replace("Z", "+00:00")).timestamp())
    except ValueError:
        return None


total = d.get("total", 0)
rate = d.get("failureRatePercent")
failures = d.get("serverErrors", 0) + d.get("transportErrors", 0) + d.get("timeouts", 0)

uptime = ""
secs = age_seconds(d.get("startedAt"))
if secs is not None:
    uptime = f"{int(secs) // 60}m {int(secs) % 60:02d}s"

print()
print(f"  {B}LOADGEN - client-visible outcomes{X}")
print(f"  {D}{url}{X}")
print()
print(f"  requests      {B}{total}{X}")
print(f"  ok (2xx)      {d.get('ok', 0)}")
print(f"  {B}failure rate  {colour(rate)}{num(rate, '%')}{X}"
      f"   {D}({failures} of {total}){X}")
print()
print(f"  {D}breakdown{X}")
print(f"    5xx         {d.get('serverErrors', 0)}")
print(f"    4xx         {d.get('clientErrors', 0)}")
print(f"    transport   {d.get('transportErrors', 0)}")
print(f"    timeouts    {d.get('timeouts', 0)}")
print()
print(f"  {D}latency (ms){X}")
print(f"    mean        {num(d.get('meanMs'))}")
print(f"    p50 {num(d.get('p50Ms'))}   p95 {num(d.get('p95Ms'))}"
      f"   p99 {num(d.get('p99Ms'))}   max {num(d.get('maxMs'))}")
if uptime:
    print()
    print(f"  {D}window        {uptime}{X}")
last = d.get("lastError")
if last:
    print()
    print(f"  {R}last error    {last}{X}")
if total == 0:
    print()
    print(f"  {D}no requests recorded yet - the load generator may be scaled to 0{X}")
PY

printf '\033]0;loadgen stats\007'

while true; do
    body=$(curl -sS --max-time 3 "$URL" 2>/dev/null)

    clear 2>/dev/null || printf '\033[2J\033[H'

    if [ -z "$body" ]; then
        printf '\n  \033[33mloadgen /stats unreachable on port %s\033[0m\n' "$PORT"
        printf '  \033[2mstart the forward:  kubectl port-forward svc/loadgen %s:%s\033[0m\n' "$PORT" "$PORT"
        printf '  \033[2mretrying every %ss\033[0m\n' "$INTERVAL"
    else
        printf '%s' "$body" | LOADGEN_URL="$URL" python3 "$FMT"
    fi

    sleep "$INTERVAL"
done
