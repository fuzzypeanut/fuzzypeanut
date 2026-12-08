#!/bin/sh
# Runs only in the disposable test container holding the synthetic CA.
set -eu
kind=$1
dns=$2
hash=$3
out=$4
umask 077
mkdir -p "$out"
openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$hash" \
    -keyout "$out/tls.key" -out "$out/request" 2>/dev/null
printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n' "$dns" >"$out/extensions"
openssl x509 -req -in "$out/request" -CA /fixtures/ca/cert -CAkey /fixtures/ca/key \
    -set_serial "0x$(openssl rand -hex 16)" -days 2 -extfile "$out/extensions" -out "$out/tls.crt" 2>/dev/null
cp /fixtures/ca/cert "$out/ca.crt"
rm "$out/request" "$out/extensions"
if [ "$kind" = workload ]; then
    openssl genpkey -algorithm ED25519 -outform DER -out "$out/readiness.pk8"
    cp /fixtures/ca/cert "$out/gateway-ca.crt"
    openssl pkey -inform DER -in "$out/readiness.pk8" -pubout >"/state/fp.workload.$hash.pub"
    chown 999:999 "/state/fp.workload.$hash.pub"
    rm "$out/ca.crt"
fi
chown -R 999:999 "$out"
