#!/bin/sh
# Start the 3-node test cluster (docker compose) and check that it works.
#
#   sh deploy/test-deploy.sh          # start and smoke-test; leaves it running
#   docker compose down -v            # stop and delete the data
#
# Missing tokens are generated into .env (mode 0600, ignored by git). Values that are
# already there are kept. All ports are published on 127.0.0.1 only.
set -eu
umask 077
cd "$(dirname -- "$0")/.."

die() { printf 'test-deploy: FAIL: %s\n' "$1" >&2; exit 1; }
for tool in docker openssl curl; do command -v "$tool" >/dev/null 2>&1 || die "$tool is required"; done

value() { sed -n "s/^$1=//p" .env | tail -n 1; }
ensure() { # name value
  [ -n "$(value "$1")" ] || printf '%s=%s\n' "$1" "$2" >> .env
}
touch .env
chmod 600 .env
[ -z "$(tail -c 1 .env)" ] || printf '\n' >> .env
ensure DARM_TOKENS "$(openssl rand -hex 32):operator,$(openssl rand -hex 32):read"
ensure DARM_CLUSTER_TOKEN "$(openssl rand -hex 32)"
ensure DARM_ALERT_TOKEN "$(openssl rand -hex 32)"
ensure GRAFANA_ADMIN_PASSWORD "$(openssl rand -hex 16)"

docker compose up -d --build || die "docker compose up failed"

wait_healthy() {
  tries=0
  until curl -sf -m 3 -o /dev/null "http://127.0.0.1:$1/darm/health"; do
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || { docker compose logs --tail 40; die "node on port $1 is not healthy"; }
    sleep 2
  done
}
for port in 3001 3002 3003; do wait_healthy "$port"; done

# The token goes to curl on stdin, never on a command line other users could read.
operator=$(value DARM_TOKENS | tr ',' '\n' | sed -n 's/:operator$//p' | head -n 1)
[ -n "$operator" ] || die "DARM_TOKENS in .env has no operator token"
api() { # curl arguments
  printf 'header = "Authorization: Bearer %s"\n' "$operator" | curl -sf -m 30 -K - "$@"
}

code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3001/darm/state)
[ "$code" = 401 ] || die "a request without a token returned $code, not 401"
api -o /dev/null http://127.0.0.1:3001/darm/state || die "the operator token is refused"

# Join the nodes, mine a block on one and check that it reaches the others. This runs
# before any memory is written: each node's long-term memory extends its own copy of the
# chain, and peers refuse blocks from a chain that is not in step with theirs.
for peer in http://darm2:3002 http://darm3:3003; do
  api -o /dev/null -X POST -H 'Content-Type: application/json' -d "{\"newNodeUrl\":\"$peer\"}" \
    http://127.0.0.1:3001/register-and-broadcast-node || die "registering $peer failed"
done
tip() { api "http://127.0.0.1:$1/blockchain" | grep -o '"hash":"[0-9a-f]*"' | tail -n 1; }
if [ "$(tip 3001)" = "$(tip 3002)" ] && [ "$(tip 3001)" = "$(tip 3003)" ]; then
  api -o /dev/null http://127.0.0.1:3001/mine || die "mining failed"
  mined=$(tip 3001)
  for port in 3002 3003; do
    [ "$(tip "$port")" = "$mined" ] || die "the block did not reach the node on port $port"
  done
else
  printf 'test-deploy: skipping the block check, the chains already differ (docker compose down -v to reset)\n'
fi

api -o /dev/null -X POST -H 'Content-Type: application/json' -d '{"claim":"deploy smoke"}' http://127.0.0.1:3001/darm/teach || die "teach failed"
api -o /dev/null -X POST -H 'Content-Type: application/json' -d '{"claim":"deploy smoke","reward":1}' http://127.0.0.1:3001/darm/observe || die "observe failed"
api -o /dev/null -X POST http://127.0.0.1:3001/darm/replay || die "replay failed"

printf 'test-deploy: PASS\n  dashboards: http://127.0.0.1:3001/darm/dashboard (also 3002, 3003)\n  tokens are in .env\n'
