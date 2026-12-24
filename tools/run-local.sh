#!/bin/bash
# Runs Castle Siege on Temper locally, end to end: tools/run-local.sh [run directory, default .run/local]
#
#   1. a local SeaweedFS bucket (Temper's durable storage),
#   2. temper-serve (the real production node, vendor/temper, untouched),
#   3. a tenant, its site issuer (the key the gateway signs guests with), the app, and the admitted bundle,
#   4. temper-gateway in front: http://127.0.0.1:$GATEWAY_PORT/apps/castle-siege/ui/
#
# It writes <run>/endpoints.txt (URLs and the app id; never a key) and stays up until Ctrl-C, or with DETACH=1 it returns once
# everything is up and leaves <run>/pids for tools/stop-local.sh. Keys are made fresh for every run and never printed.
# Prerequisites: tools/admit.sh has admitted the spec into .admit/castle, temper-serve/admit-dev are built (Phase 0),
# and `cargo build --release -p temper-gateway` (done below if missing).
set -u
here=$(cd "$(dirname "$0")/.." && pwd)
root=$here/vendor/temper
base=$(mkdir -p "${1:-$here/.run/local}" && cd "${1:-$here/.run/local}" && pwd)
built=${CARGO_TARGET_DIR:-$root/target}/debug
weed=${WEED:-$HOME/opt/seaweedfs/weed}
gateway=$here/target/release/temper-gateway
admitted=$here/.admit/castle
ui=$here/apps/castle-siege-temper/ui
GATEWAY_PORT=${GATEWAY_PORT:-}

[ -x "$gateway" ] || (cd "$here" && cargo build --release -q -p temper-gateway) || exit 1
[ -f "$admitted/bundle.txt" ] || { echo "no admitted bundle: run DEV_UNPINNED=1 tools/admit.sh apps/castle-siege-temper/spec.qnt $here/.admit/castle"; exit 1; }

rm -rf "$base"/{keys,data,out,stores,bucket,secrets}
mkdir -p "$base/keys" "$base/data" "$base/out" "$base/stores" "$base/bucket" "$base/secrets"
keys=$base/keys out=$base/out
chmod 700 "$keys" "$base/secrets"
: >"$base/pids"
spawn() { "$@" & echo $! >>"$base/pids"; }
stop() { "$here/tools/stop-local.sh" "$base" >/dev/null; }

free_port() { # first port from $1 upward that nothing listens on
    local p=$1
    while (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; do p=$((p + 1)); done
    echo "$p"
}

# ---- 1. the bucket ----
(umask 077
    { openssl rand -hex 12; openssl rand -hex 24; } >"$base/secrets/keys"
    { read -r access; read -r secret; } <"$base/secrets/keys"
    printf '{"identities":[{"name":"run","credentials":[{"accessKey":"%s","secretKey":"%s"}],"actions":["Admin","Read","Write","List"]}]}' \
        "$access" "$secret" >"$base/secrets/s3.json"
    printf 'user = "%s:%s"\naws-sigv4 = "aws:amz:us-east-1:s3"\n' "$access" "$secret" >"$base/secrets/curl.conf")
s3port=$(free_port 18333)
spawn "$weed" server -dir="$base/bucket" -s3 -s3.config="$base/secrets/s3.json" -s3.port="$s3port" -ip=127.0.0.1 -ip.bind=127.0.0.1 \
    -master.port=$((s3port + 100)) -volume.port=$((s3port + 200)) -filer.port=$((s3port + 300)) \
    -volume.max=20 -master.volumeSizeLimitMB=128 >"$out/weed.log" 2>&1
endpoint=http://127.0.0.1:$s3port
s3() { curl -s --config "$base/secrets/curl.conf" -o /dev/null -w '%{http_code}' "$@"; }
echo ready >"$out/ready"
for _ in $(seq 1 90); do
    s3 -X PUT "$endpoint/run" >/dev/null
    [ "$(s3 -T "$out/ready" "$endpoint/run/ready")" = 200 ] && break
    sleep 1
done
[ "$(s3 -X DELETE "$endpoint/run/ready")" = 204 ] || { echo "the bucket did not come up"; tail -5 "$out/weed.log"; stop; exit 2; }
echo "bucket:  SeaweedFS at $endpoint"

# ---- keys (made by temper-gateway itself; only public points are ever printed into files) ----
umask 077
openssl rand -hex 32 >"$keys/root"
read -r ox oy < <("$gateway" key "$keys/operator.pem")
read -r sx sy < <("$gateway" key "$keys/site.pem")
operator=https://operator.castle.invalid/ site=https://site.castle.invalid/
printf '%s\nk1\n%s\n%s\n' "$operator" "$ox" "$oy" >"$keys/operator-issuer"
"$gateway" sign "$keys/operator.pem" k1 "$operator" platform operator >"$keys/platform.token"
"$gateway" sign "$keys/site.pem" k1 "$site" records castle-deployer 7200 >"$keys/deployer.token"
"$root/tools/first-run/node-keys.sh" "$keys"
umask 022

# ---- 2. the node ----
port=$(free_port 18080)
spawn "$built/temper-serve" --listen "127.0.0.1:$port" --bucket-endpoint "$endpoint" --bucket run --bucket-keys "$base/secrets/keys" \
    --node 1 --data "$base/data" --root-key "$keys/root" --platform-issuer "$keys/operator-issuer" --messaging "127.0.0.1:0" \
    --node-authority "$keys/node-authority.pem" --node-certificate "$keys/node.pem" --node-key "$keys/node-key.pem" \
    --stores "$base/stores" >>"$out/node.log" 2>&1
for _ in $(seq 1 300); do grep -q 'listening on' "$out/node.log" && break; sleep 0.2; done
grep -q 'listening on' "$out/node.log" || { echo "the node did not come up"; tail -20 "$out/node.log"; stop; exit 1; }
url=http://127.0.0.1:$port
echo "node:    temper-serve at $url"

# ---- 3. tenant, issuer, app, bundle ----
call() { # <who> <method> <path> [json body]
    printf 'header = "Authorization: Bearer %s"\n' "$(cat "$keys/$1.token")" >"$keys/curl-$1.conf"
    local args=()
    [ "$2" = POST ] && args=(-X POST -H "Idempotency-Key: ${IDEM:-run-local-$(openssl rand -hex 8)}" -H "content-type: application/json" --data-binary "${4:-{\}}")
    curl -sS --max-time 120 --config "$keys/curl-$1.conf" -o "$out/said" -w '%{http_code}' "${args[@]}" "$url$3"
}
said() { sed -n "s/.*\"$1\":\"\{0,1\}\([^\",}]*\).*/\1/p" "$out/said" | head -1; }
[ "$(call platform POST /tenants)" = 200 ] || { echo "tenant: $(cat "$out/said")"; stop; exit 1; }; tenant=$(said tenant)
code=$(call platform POST "/tenants/$tenant/issuers" "{\"issuer\":\"$site\",\"audience\":\"records\",\"keys\":[{\"kid\":\"k1\",\"crv\":\"P-256\",\"x\":\"$sx\",\"y\":\"$sy\"}],\"signs_people_in\":true}")
[ "$code" = 200 ] || { echo "issuer: $code $(cat "$out/said")"; stop; exit 1; }
[ "$(call deployer POST /apps '{"readable_name":"castle-siege"}')" = 200 ] || { echo "app: $(cat "$out/said")"; stop; exit 1; }; app=$(said app)
width() { printf '%32s' "$1" | tr ' ' 0; }
store=$base/stores/t$(width "$tenant")-a$(width "$app")-
tools=$HOME/opt/solvers:$(dirname "$(rustup which rustc)"):$HOME/opt/verus-0.2026.10.26/verus-x86-linux:$built:$PATH
PATH=$tools "$root/target/our-tools/admit-dev" --bundle "$admitted/bundle.txt" --store "$store" --stand-in-passes "$admitted/stand-in-passes" >"$out/admission" 2>&1
grep -q "admitted" "$out/admission" || { echo "admission into the store failed"; tail -5 "$out/admission"; stop; exit 1; }
deploy_key=deploy-$(openssl rand -hex 8)  # the SAME key on every retry: a retry asks "is my deploy confirmed yet?"
for _ in $(seq 1 60); do
    IDEM=$deploy_key call deployer POST "/apps/$app/bundles" "@$admitted/bundle.txt" >/dev/null
    echo "deploy try: $(head -c 200 "$out/said")" >>"$out/deploy.log"
    grep -q '"nodes_confirmed":true' "$out/said" && break
    sleep 0.5
done
grep -q '"nodes_confirmed":true' "$out/said" || { echo "deploy: $(head -c 300 "$out/said")"; stop; exit 1; }
echo "app:     castle-siege = $app (bundle deployed)"

# ---- 4. the gateway ----
[ -n "$GATEWAY_PORT" ] || GATEWAY_PORT=$(free_port 18790)
spawn "$gateway" serve --listen "127.0.0.1:$GATEWAY_PORT" --temper "$url" --app "castle-siege=$app" --ui "castle-siege=$ui" \
    --issuer "$site" --audience records --kid k1 --key "$keys/site.pem" \
    --presence castle-siege/GameRoom=connect,disconnect \
    --aim-rule castle-siege/GameRoom=AIM,status,ActiveTurn,shooter,turn_team,p_team,mist_a_left,mist_b_left,TeamA \
    --closed-rule castle-siege/GameRoom=status,Closed --replace castle-siege/GameRoom \
    --trim-text castle-siege/set_team_name=name,24 \
    --leaderboard /api/games/leaderboard=castle-siege/Leaderboard/global,matches,wins,damage,p_name \
    --leaderboard /apps/castle-siege/api/leaderboard=castle-siege/Leaderboard/global,matches,wins,damage,p_name \
    --learn castle-siege/GameRoom=open_room:owner,join:p_name >"$out/gateway.log" 2>&1
for _ in $(seq 1 100); do grep -q 'listening on' "$out/gateway.log" && break; sleep 0.1; done
grep -q 'listening on' "$out/gateway.log" || { echo "the gateway did not come up"; cat "$out/gateway.log"; stop; exit 1; }
gw=http://127.0.0.1:$GATEWAY_PORT
printf 'TEMPER_URL=%s\nGATEWAY_URL=%s\nAPP_ID=%s\nTENANT=%s\n' "$url" "$gw" "$app" "$tenant" >"$base/endpoints.txt"
echo "gateway: $gw   UI: $gw/apps/castle-siege/ui/"
if [ "${DETACH:-0}" = 1 ]; then exit 0; fi
trap 'stop; echo stopped' INT TERM EXIT
echo "Ctrl-C stops everything."
while sleep 3600; do :; done
