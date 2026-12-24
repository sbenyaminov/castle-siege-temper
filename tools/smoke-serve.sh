#!/bin/bash
# Phase 0/1 smoke test of the REAL production node with Castle Siege: tools/smoke-serve.sh <run directory>
# Our copy of vendor/temper/tools/first-run/with-rules.sh (kept outside vendor/): a local SeaweedFS bucket (the native
# weed binary instead of docker), temper-serve as its own process, a tenant + issuer + app over HTTP, the admitted bundle
# (tools/admit.sh's .admit/castle, with DEV_UNPINNED=1 since module_compile's pin can't be reproduced here), then two
# players (Ann, Bob) play the lobby flow over plain HTTP, and a read waits on x-temper-min-position for the next commit.
# Every key is made here, for this run, and nothing prints one.
set -u
here=$(cd "$(dirname "$0")/.." && pwd)
root=$here/vendor/temper
base=$(mkdir -p "$1" && cd "$1" && pwd)
built=${CARGO_TARGET_DIR:-$root/target}/debug
weed=${WEED:-$HOME/opt/seaweedfs/weed}
token="python3 -I $root/tools/first-run/token.py"
admitted=$here/.admit/castle
rm -rf "$base"/{keys,data,out,stores,bucket,secrets}
mkdir -p "$base/keys" "$base/data" "$base/out" "$base/stores" "$base/bucket" "$base/secrets"
keys=$base/keys out=$base/out
chmod 700 "$keys" "$base/secrets"
pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null; done; }
trap cleanup EXIT

# ---- the bucket ----
(umask 077
    { openssl rand -hex 12; openssl rand -hex 24; } >"$base/secrets/keys"
    { read -r access; read -r secret; } <"$base/secrets/keys"
    printf '{"identities":[{"name":"run","credentials":[{"accessKey":"%s","secretKey":"%s"}],"actions":["Admin","Read","Write","List"]}]}' \
        "$access" "$secret" >"$base/secrets/s3.json"
    printf 'user = "%s:%s"\naws-sigv4 = "aws:amz:us-east-1:s3"\n' "$access" "$secret" >"$base/secrets/curl.conf")
read -r s3port port < <(python3 -I "$root/tools/first-run/free-ports.py" 1 1)
"$weed" server -dir="$base/bucket" -s3 -s3.config="$base/secrets/s3.json" -s3.port="$s3port" -ip=127.0.0.1 -ip.bind=127.0.0.1 \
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
echo "bucket: SeaweedFS $("$weed" version 2>/dev/null | head -1) at $endpoint"

# ---- keys ----
umask 077
openssl rand -hex 32 >"$keys/root"
read -r ox oy < <($token key "$keys/operator.pem")
read -r sx sy < <($token key "$keys/site.pem")
operator=https://operator.castle.invalid/ site=https://site.castle.invalid/
printf '%s\nk1\n%s\n%s\n' "$operator" "$ox" "$oy" >"$keys/operator-issuer"
$token sign "$keys/operator.pem" k1 "$operator" platform operator >"$keys/platform.token"
$token sign "$keys/site.pem" k1 "$site" records subject-ann >"$keys/ann.token"
$token sign "$keys/site.pem" k1 "$site" records subject-bob >"$keys/bob.token"
"$root/tools/first-run/node-keys.sh" "$keys"
umask 022

# ---- the node ----
"$built/temper-serve" --listen ":$port" --bucket-endpoint "$endpoint" --bucket run --bucket-keys "$base/secrets/keys" \
    --node 1 --data "$base/data" --root-key "$keys/root" --platform-issuer "$keys/operator-issuer" --messaging ":0" \
    --node-authority "$keys/node-authority.pem" --node-certificate "$keys/node.pem" --node-key "$keys/node-key.pem" \
    --stores "$base/stores" >>"$out/node.log" 2>&1 &
pids+=($!)
for _ in $(seq 1 300); do grep -q 'listening on' "$out/node.log" && break; sleep 0.2; done
grep -q 'listening on' "$out/node.log" || { echo "the node did not come up"; tail -20 "$out/node.log"; exit 1; }
url=http://127.0.0.1:$port
echo "node: temper-serve on $url"

n=0
call() { # <who> <method> <path> [body file] [extra header]
    local who=$1 method=$2 path=$3 body=${4:-} extra=${5:-}
    local conf="$keys/curl-$1.conf" args=()
    n=$((n + 1))
    printf 'header = "Authorization: Bearer %s"\n' "$(cat "$keys/$who.token")" >"$conf"
    [ "$method" = POST ] && args=(-X POST -H "Idempotency-Key: smoke-$n" --data-binary "@${body:-/dev/null}")
    [ -n "$extra" ] && args+=(-H "$extra")
    code=$(curl -sS --max-time 120 --config "$conf" -o "$out/said" -w '%{http_code}' "${args[@]}" "$url$path")
    echo "$ $method $path  # as $who"
    echo "$code $(head -c 400 "$out/said")"
}
said() { sed -n "s/.*\"$1\":\"\{0,1\}\([^\",}]*\).*/\1/p" "$out/said" | head -1; }
body() { printf '%s' "$1" >"$out/body"; echo "$out/body"; }

call platform POST /tenants "$(body '{}')"; tenant=$(said tenant)
call platform POST "/tenants/$tenant/issuers" "$(body "{\"issuer\":\"$site\",\"audience\":\"records\",\"keys\":[{\"kid\":\"k1\",\"crv\":\"P-256\",\"x\":\"$sx\",\"y\":\"$sy\"}],\"signs_people_in\":true}")"
call ann POST /apps "$(body '{"readable_name":"castle-siege"}')"; app=$(said app)
[ -n "$app" ] || { echo "no app"; exit 1; }
width() { printf '%32s' "$1" | tr ' ' 0; }
prefix="t$(width "$tenant")-a$(width "$app")-"
store=$base/stores/$prefix
# Admission into this app's own store (the dev runner: the production pipeline with the one unpinned tool named).
tools=$HOME/opt/solvers:$(dirname "$(rustup which rustc)"):$HOME/opt/verus-0.2026.10.26/verus-x86-linux:$built:$PATH
PATH=$tools "$root/target/our-tools/admit-dev" --bundle "$admitted/bundle.txt" --store "$store" --stand-in-passes "$admitted/stand-in-passes" | tee "$out/admission"
grep -q "admitted" "$out/admission" || exit 1
call ann POST "/apps/$app/bundles" "$admitted/bundle.txt"
for _ in $(seq 1 60); do
    grep -q '"nodes_confirmed":true' "$out/said" && break
    sleep 0.5
    printf 'header = "Authorization: Bearer %s"\n' "$(cat "$keys/ann.token")" >"$keys/curl-ann.conf"
    curl -sS --max-time 120 --config "$keys/curl-ann.conf" -o "$out/said" -X POST -H "Idempotency-Key: smoke-$n" \
        --data-binary "@$admitted/bundle.txt" "$url/apps/$app/bundles" >/dev/null
done
echo "deployed: $(head -c 300 "$out/said")"
call platform POST "/tenants/$tenant/apps/$app/grants" "$(body "{\"issuer\":\"$site\",\"subject\":\"subject-ann\",\"role\":\"owner\"}")"

room="/apps/$app/tdata/GameRoom('smoke1')"
echo "---- two players ----"
call ann POST "$room/App.open_room" "$(body '{"name":"Ann","lobby":"global","board":"global"}')"
call bob POST "$room/App.join" "$(body '{"name":"Bob"}')"
call bob POST "$room/App.join" "$(body '{"name":"Bob"}')"
call ann POST "$room/App.set_team_name" "$(body '{"name":"Red Dragons"}')"
call ann POST "$room/App.set_ready" "$(body '{"ready":true}')"
call bob POST "$room/App.set_ready" "$(body '{"ready":true}')"
call bob POST "$room/App.start_game" "$(body '{}')"
call ann GET "$room"; pos=$(said position)
echo "---- a read that waits for the next commit (x-temper-min-position: $((pos + 1))) ----"
( sleep 2; call bob POST "$room/App.disconnect" "$(body '{}')" >"$out/background" ) &
start=$(date +%s.%N)
call ann GET "$room" "" "x-temper-min-position: $((pos + 1))"
echo "waited $(echo "$(date +%s.%N) - $start" | bc) s"; wait; cat "$out/background"
call bob POST "$room/App.connect" "$(body '{}')"
call bob GET "$room"
call ann GET "/apps/$app/tdata/Lobby('global')"
call ann POST "$room/App.start_game" "$(body '{}')"
sleep 2
call ann GET "$room"
call ann GET "/apps/$app/tdata/GameRoom('smoke1')/\$commits"
call ann GET "/apps/$app/tdata/\$events"
echo "smoke: done"
