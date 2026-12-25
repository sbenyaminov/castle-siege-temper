#!/bin/bash
# Container start-up, the same steps as tools/run-local.sh:
#   1. a local SeaweedFS S3 bucket (Temper's durable storage),
#   2. temper-serve on 127.0.0.1:18080 (private; only the gateway talks to it),
#   3. fresh keys, a tenant, its site issuer, the app, and the pre-admitted bundle copied into the app's store + deployed,
#   4. temper-gateway on 0.0.0.0:$PORT with every Castle Siege flag, serving /apps/castle-siege/ui/.
# Keys are generated on every boot and never printed. If any process dies, the container exits so Render restarts it.
set -u
data=${TEMPER_DATA:-/data}
mkdir -p "$data" 2>/dev/null || data=/tmp/temper-data
[ -w "$data" ] || data=/tmp/temper-data
rm -rf "$data"/* "$data"/.[!.]* 2>/dev/null
base=$data
mkdir -p "$base/keys" "$base/data" "$base/out" "$base/stores" "$base/bucket" "$base/secrets"
keys=$base/keys out=$base/out
chmod 700 "$keys" "$base/secrets"
admitted=/app/admitted
port=18080
s3port=18333

pids=()
shutdown() { trap - EXIT TERM INT; for p in "${pids[@]}"; do kill "$p" 2>/dev/null; done; wait 2>/dev/null; }
trap 'shutdown' EXIT TERM INT

# ---- 1. the bucket ----
(umask 077
    { openssl rand -hex 12; openssl rand -hex 24; } >"$base/secrets/keys"
    { read -r access; read -r secret; } <"$base/secrets/keys"
    printf '{"identities":[{"name":"run","credentials":[{"accessKey":"%s","secretKey":"%s"}],"actions":["Admin","Read","Write","List"]}]}' \
        "$access" "$secret" >"$base/secrets/s3.json"
    printf 'user = "%s:%s"\naws-sigv4 = "aws:amz:us-east-1:s3"\n' "$access" "$secret" >"$base/secrets/curl.conf")
weed server -dir="$base/bucket" -s3 -s3.config="$base/secrets/s3.json" -s3.port="$s3port" -ip=127.0.0.1 -ip.bind=127.0.0.1 \
    -master.port=$((s3port + 100)) -volume.port=$((s3port + 200)) -filer.port=$((s3port + 300)) \
    -volume.max=20 -master.volumeSizeLimitMB=128 >"$out/weed.log" 2>&1 &
pids+=($!)
endpoint=http://127.0.0.1:$s3port
s3() { curl -s --config "$base/secrets/curl.conf" -o /dev/null -w '%{http_code}' "$@"; }
echo ready >"$out/ready"
for _ in $(seq 1 90); do
    s3 -X PUT "$endpoint/run" >/dev/null
    [ "$(s3 -T "$out/ready" "$endpoint/run/ready")" = 200 ] && break
    sleep 1
done
[ "$(s3 -X DELETE "$endpoint/run/ready")" = 204 ] || { echo "the bucket did not come up"; tail -5 "$out/weed.log"; exit 2; }
echo "bucket:  SeaweedFS ready"

# ---- keys (made by temper-gateway itself; only public points are ever written into files) ----
umask 077
openssl rand -hex 32 >"$keys/root"
read -r ox oy < <(temper-gateway key "$keys/operator.pem")
read -r sx sy < <(temper-gateway key "$keys/site.pem")
operator=https://operator.castle.invalid/ site=https://site.castle.invalid/
printf '%s\nk1\n%s\n%s\n' "$operator" "$ox" "$oy" >"$keys/operator-issuer"
temper-gateway sign "$keys/operator.pem" k1 "$operator" platform operator >"$keys/platform.token"
temper-gateway sign "$keys/site.pem" k1 "$site" records castle-deployer 7200 >"$keys/deployer.token"
bash /app/node-keys.sh "$keys"
umask 022

# ---- 2. the node ----
temper-serve --listen "127.0.0.1:$port" --bucket-endpoint "$endpoint" --bucket run --bucket-keys "$base/secrets/keys" \
    --node 1 --data "$base/data" --root-key "$keys/root" --platform-issuer "$keys/operator-issuer" --messaging "127.0.0.1:0" \
    --node-authority "$keys/node-authority.pem" --node-certificate "$keys/node.pem" --node-key "$keys/node-key.pem" \
    --stores "$base/stores" >>"$out/node.log" 2>&1 &
pids+=($!)
for _ in $(seq 1 300); do grep -q 'listening on' "$out/node.log" && break; sleep 0.2; done
grep -q 'listening on' "$out/node.log" || { echo "the node did not come up"; tail -20 "$out/node.log"; exit 1; }
url=http://127.0.0.1:$port
echo "node:    temper-serve ready"

# ---- 3. tenant, issuer, app, bundle ----
call() { # <who> <method> <path> [json body]
    printf 'header = "Authorization: Bearer %s"\n' "$(cat "$keys/$1.token")" >"$keys/curl-$1.conf"
    local args=()
    [ "$2" = POST ] && args=(-X POST -H "Idempotency-Key: ${IDEM:-boot-$(openssl rand -hex 8)}" -H "content-type: application/json" --data-binary "${4:-{\}}")
    curl -sS --max-time 120 --config "$keys/curl-$1.conf" -o "$out/said" -w '%{http_code}' "${args[@]}" "$url$3"
}
said() { sed -n "s/.*\"$1\":\"\{0,1\}\([^\",}]*\).*/\1/p" "$out/said" | head -1; }
[ "$(call platform POST /tenants)" = 200 ] || { echo "tenant: $(cat "$out/said")"; exit 1; }; tenant=$(said tenant)
code=$(call platform POST "/tenants/$tenant/issuers" "{\"issuer\":\"$site\",\"audience\":\"records\",\"keys\":[{\"kid\":\"k1\",\"crv\":\"P-256\",\"x\":\"$sx\",\"y\":\"$sy\"}],\"signs_people_in\":true}")
[ "$code" = 200 ] || { echo "issuer: $code $(cat "$out/said")"; exit 1; }
[ "$(call deployer POST /apps '{"readable_name":"castle-siege"}')" = 200 ] || { echo "app: $(cat "$out/said")"; exit 1; }; app=$(said app)
width() { printf '%32s' "$1" | tr ' ' 0; }
store=$base/stores/t$(width "$tenant")-a$(width "$app")-
# The verdict + compiled WASM were admitted at development time; put them where admission would have written them.
mkdir -p "$store" && cp -r "$admitted/store/." "$store/"
deploy_key=deploy-$(openssl rand -hex 8)
for _ in $(seq 1 60); do
    IDEM=$deploy_key call deployer POST "/apps/$app/bundles" "@$admitted/bundle.txt" >/dev/null
    grep -q '"nodes_confirmed":true' "$out/said" && break
    sleep 0.5
done
grep -q '"nodes_confirmed":true' "$out/said" || { echo "deploy: $(head -c 300 "$out/said")"; exit 1; }
echo "app:     castle-siege = $app (bundle deployed)"

# ---- 4. the gateway (public) ----
temper-gateway serve --listen "0.0.0.0:${PORT:-10000}" --temper "$url" --app "castle-siege=$app" --ui "castle-siege=/app/ui" \
    --issuer "$site" --audience records --kid k1 --key "$keys/site.pem" \
    --presence castle-siege/GameRoom=connect,disconnect \
    --aim-rule castle-siege/GameRoom=AIM,status,ActiveTurn,shooter,turn_team,p_team,mist_a_left,mist_b_left,TeamA \
    --closed-rule castle-siege/GameRoom=status,Closed --replace castle-siege/GameRoom \
    --trim-text castle-siege/set_team_name=name,24 \
    --leaderboard /api/games/leaderboard=castle-siege/Leaderboard/global,matches,wins,damage,p_name \
    --leaderboard /apps/castle-siege/api/leaderboard=castle-siege/Leaderboard/global,matches,wins,damage,p_name \
    --learn castle-siege/GameRoom=open_room:owner,join:p_name >"$out/gateway.log" 2>&1 &
gw=$!
pids+=($gw)
for _ in $(seq 1 100); do grep -q 'listening on' "$out/gateway.log" && break; sleep 0.1; done
grep -q 'listening on' "$out/gateway.log" || { echo "the gateway did not come up"; cat "$out/gateway.log"; exit 1; }
echo "gateway: listening on 0.0.0.0:${PORT:-10000}   UI: /apps/castle-siege/ui/"

# Stay up while every process lives; exit (so Render restarts the service) if one dies.
while true; do
    for p in "${pids[@]}"; do
        kill -0 "$p" 2>/dev/null || { echo "a process exited; shutting down"; tail -20 "$out/node.log" "$out/gateway.log"; exit 1; }
    done
    sleep 5 & wait $!
done
