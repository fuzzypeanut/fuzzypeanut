#!/usr/bin/env bash
# The object storage image on one volume together with the upstream image that earlier installations ran (AMD64):
# each reads the objects, metadata and unfinished uploads of the other unchanged. Also checks how the image starts.
#
#   run.sh IMAGE
#
# Needs Docker, jq and curl 8 or later. Creates and removes its own containers and volumes.
set -euo pipefail
image=${1:?Usage: run.sh IMAGE}
upstream=versity/versitygw@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158
python_image=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
name=fp-object-storage-test-$$
work=$(mktemp -d)
chmod 0755 "$work"
cleanup() {
    docker rm -f "$name" >/dev/null 2>&1 || true
    docker volume rm "$name" "$name-tls" >/dev/null 2>&1 || true
    rm -rf -- "$work"
}
trap cleanup EXIT
fail() { echo "FAIL $*" >&2; docker logs "$name" >&2 || true; exit 1; }
pass() { echo "PASS $*"; }

docker volume create "$name" >/dev/null
docker volume create "$name-tls" >/dev/null
docker run --rm --network none -v "$name:/data" -v "$name-tls:/tls" -v "$work:/out" -w /tls "$python_image" sh -ec '
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=localhost \
        -addext subjectAltName=DNS:localhost -keyout tls.key -out tls.crt 2>/dev/null
    openssl rand -hex 20 >access; openssl rand -hex 32 >secret
    cp tls.crt access secret /out/; chmod 0644 /out/*
    chown 999:999 /data /tls/*; chmod 0400 /tls/*'
key="$(cat "$work/access"):$(cat "$work/secret")"

# start IMAGE [ENTRYPOINT ARGUMENT...]: with the restrictions of tools/installer/compose.yaml.
start() {
    docker rm -f "$name" >/dev/null 2>&1 || true
    local run=$1 entrypoint=()
    shift
    if [[ $# -gt 0 ]]; then entrypoint=(--entrypoint "$1"); shift; fi
    docker run -d --name "$name" --user 999:999 --read-only --cap-drop ALL --security-opt no-new-privileges --memory 256m \
        -e FP_BUCKET=bucket -v "$name-tls:/tls:ro" -v "$name:/data" -p 127.0.0.1::7070 "${entrypoint[@]}" "$run" "$@" >/dev/null
    port=$(docker port "$name" 7070/tcp | head -1); port=${port##*:}
    for _ in $(seq 60); do
        if curl -s -o /dev/null --cacert "$work/tls.crt" "https://localhost:$port/"; then return; fi
        sleep 0.5
    done
    fail "$run did not start"
}
start_upstream() {
    start "$upstream" sh -ec 'mkdir -p /data/bucket; export ROOT_ACCESS_KEY="$(cat /tls/access)" ROOT_SECRET_KEY="$(cat /tls/secret)"
        exec versitygw --port :7070 --cert /tls/tls.crt --key /tls/tls.key --quiet posix /data'
}
s3() {
    local path=$1
    shift
    curl -fsS --cacert "$work/tls.crt" --aws-sigv4 aws:amz:us-east-1:s3 --user "$key" "$@" "https://localhost:$port/bucket$path"
}
put() { s3 "/$1" -X PUT -H 'Content-Type: application/x-test' -H "x-amz-meta-origin: $2" --data-binary "@$work/$3"; }
# snapshot FILE: every object's name, content, type, tag, time and own metadata.
snapshot() {
    local object
    for object in "${objects[@]}"; do
        printf '%s %s\n' "$object" "$(s3 "/$object" | sha256sum | cut -d' ' -f1)"
        s3 "/$object" -I | tr -d '\r' | grep -iE '^(content-length|content-type|etag|last-modified|x-amz-meta-)' | sort
    done >"$1"
    s3 '?list-type=2' | grep -oE '<(Key|Size|ETag)>[^<]*' >>"$1"
}

head -c 20971520 /dev/urandom >"$work/large"
head -c 5242880 /dev/urandom >"$work/part1"
head -c 1000 /dev/urandom >"$work/part2"
: >"$work/empty"
echo text >"$work/small"
finish_upload() { # KEY ID ETAG1 ETAG2
    s3 "/$1?uploadId=$2" -X POST -H 'Content-Type: application/xml' --data-binary "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>$3</ETag></Part><Part><PartNumber>2</PartNumber><ETag>$4</ETag></Part></CompleteMultipartUpload>" >/dev/null
}
begin_upload() { s3 "/$1?uploads=" -X POST -H 'Content-Type: application/x-test' | grep -oP '<UploadId>\K[^<]+'; }
part() { s3 "/$1?partNumber=$3&uploadId=$2" -X PUT -D - -o /dev/null --data-binary "@$work/part$3" | tr -d '\r' | sed -n 's/^[Ee][Tt]ag: //p'; }
both=$(cat "$work/part1" "$work/part2" | sha256sum | cut -d' ' -f1)

start_upstream
objects=(folder/small empty large)
put folder/small upstream small
put empty upstream empty
put large upstream large
upload=$(begin_upload parts-upstream)
one=$(part parts-upstream "$upload" 1)
snapshot "$work/upstream"
start "$image"
snapshot "$work/ours"
diff "$work/upstream" "$work/ours" || fail 'our image reads the volume of the upstream image differently'
[[ "$(sed -n 's/^large //p' "$work/ours")" == "$(sha256sum "$work/large" | cut -d' ' -f1)" ]] || fail 'the large object changed'
pass 'our image returns every object of the upstream image with the same bytes and metadata'
two=$(part parts-upstream "$upload" 2)
finish_upload parts-upstream "$upload" "$one" "$two"
[[ "$(s3 /parts-upstream | sha256sum | cut -d' ' -f1)" == "$both" ]] || fail 'the continued upload is not the object'
pass 'our image completes an upload that the upstream image began'

put ours/large ours large
put folder/small ours small
s3 /empty -X DELETE
upload=$(begin_upload parts-ours)
one=$(part parts-ours "$upload" 1)
objects=(folder/small large ours/large parts-upstream)
snapshot "$work/ours"
start_upstream
snapshot "$work/upstream"
diff "$work/ours" "$work/upstream" || fail 'the upstream image reads the volume of our image differently'
! s3 /empty >/dev/null 2>&1 || fail 'a deleted object came back'
two=$(part parts-ours "$upload" 2)
finish_upload parts-ours "$upload" "$one" "$two"
[[ "$(s3 /parts-ours | sha256sum | cut -d' ' -f1)" == "$both" ]] || fail 'the continued upload is not the object'
pass 'after going back, the upstream image does the same with the volume of our image'

start "$image"
[[ "$(docker inspect "$name" --format '{{.Config.User}}')" == 999:999 ]] || fail 'the user is not 999:999'
! docker inspect "$name" | grep -qF -e "$(cat "$work/access")" -e "$(cat "$work/secret")" || fail 'the container definition holds a credential'
docker top "$name" -eo pid,args >"$work/processes"
grep -q versitygw "$work/processes" || fail 'the gateway is not in the list of processes'
! grep -qF -e "$(cat "$work/access")" -e "$(cat "$work/secret")" "$work/processes" || fail 'the command line holds a credential'
status=$(curl -s -o /dev/null -w '%{http_code}' --cacert "$work/tls.crt" "https://localhost:$port/bucket/large")
[[ "$status" == 403 ]] || fail "an unsigned request got $status"
docker stop -t 10 "$name" >/dev/null
[[ "$(docker inspect "$name" --format '{{.State.ExitCode}}')" != 137 ]] || fail 'the gateway did not stop in ten seconds'
pass 'runs as 999:999 on a read-only root, keeps the credentials out of its definition and command line, and stops on request'
docker rm "$name" >/dev/null
if docker run --name "$name" --network none "$image" >"$work/log" 2>&1; then fail 'started without credentials'; fi
grep -q 'The object storage cannot start: open /tls/access' "$work/log" || fail 'the reason is missing'
pass 'refuses to start without credentials and says why'
