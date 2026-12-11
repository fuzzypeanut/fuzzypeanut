#!/bin/sh
# Execute only in a disposable fixture container. The private CA is test-only.
set -eu
umask 077
root=/fixtures
mkdir -p "$root/ca" "$root/client"
# Like the installation CA: one intermediate level, for the controller's workload CA.
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=FuzzyPeanut-test-CA \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:1" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -keyout "$root/ca/key" -out "$root/ca/cert" 2>/dev/null

for service in postgres rabbitmq redis otel client; do
    directory="$root/$service"
    mkdir -p "$directory"
    openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$service" \
        -keyout "$directory/tls.key" -out "$directory/request" 2>/dev/null
    printf 'subjectAltName=DNS:%s,DNS:fp-%s,DNS:localhost\nextendedKeyUsage=serverAuth,clientAuth\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n' \
        "$service" "$service" > "$directory/extensions"
    openssl x509 -req -in "$directory/request" -CA "$root/ca/cert" -CAkey "$root/ca/key" \
        -CAcreateserial -days 2 -extfile "$directory/extensions" -out "$directory/tls.crt" 2>/dev/null
    cp "$root/ca/cert" "$directory/ca.crt"
    rm "$directory/request" "$directory/extensions"
done

openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=Untrusted-fixture \
    -keyout "$root/client/untrusted.key" -out "$root/client/untrusted.crt" 2>/dev/null
openssl rand -hex 32 > "$root/postgres/admin-password"
for file in first-migration first-runtime second-migration second-runtime third-migration third-runtime; do
    openssl rand -hex 32 > "$root/client/$file"
done
redis_password="$(openssl rand -hex 32)"
printf '%s' "$redis_password" > "$root/client/redis-password"
redis_hash="$(printf '%s' "$redis_password" | openssl dgst -sha256 -r | cut -d ' ' -f1)"
printf 'user default off\nuser fixture on #%s ~fixture:* +ping +get +set +incr +publish +subscribe +unsubscribe &fixture:*\n' "$redis_hash" > "$root/redis/users.acl"

rabbit_password="$(openssl rand -hex 32)"
printf '%s' "$rabbit_password" > "$root/client/rabbit-password"
openssl rand 4 > "$root/ca/rabbit-salt"
rabbit_hash="$(
    { cat "$root/ca/rabbit-salt"; { cat "$root/ca/rabbit-salt"; printf '%s' "$rabbit_password"; } | openssl dgst -sha256 -binary; } |
        openssl base64 -A
)"
cat > "$root/rabbitmq/definitions.json" <<JSON
{"users":[{"name":"fixture","password_hash":"$rabbit_hash","hashing_algorithm":"rabbit_password_hashing_sha256","tags":[]}],"vhosts":[{"name":"fixture"},{"name":"other"}],"permissions":[{"user":"fixture","vhost":"fixture","configure":"^fixture[.]","write":"^fixture[.]","read":"^fixture[.]"}]}
JSON

chown -R 999:999 "$root/postgres" "$root/rabbitmq" "$root/redis" "$root/client"
chown -R 10001:10001 "$root/otel"
