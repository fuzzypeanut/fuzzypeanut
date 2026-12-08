#!/bin/sh
# Run only in a disposable container with the synthetic make-fixtures.sh output.
set -eu
umask 077
root=/fixtures
directories="$root/live"
mkdir -p "$directories"
for component in identity fp-auth authorization audit; do
  d="$directories/$component"
  mkdir -p "$d" "$root/operator/$component"
  service=$(printf '%s' "$component" | tr - _)
  printf 'postgresql://fp_%s_runtime:%s@postgres/fp_%s?sslrootcert=/run/fp/ca.crt\n' "$service" "$(cat "$root/client/first-runtime")" "$service" > "$d/database-url"
  printf 'postgresql://fp_%s_migration:%s@postgres/fp_%s?sslrootcert=/run/fp/ca.crt\n' "$service" "$(cat "$root/client/first-migration")" "$service" > "$root/operator/$component/database-url"
  cp "$root/client/ca.crt" "$d/ca.crt"
  openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$component" -keyout "$d/tls.key" -out "$d/csr" 2>/dev/null
  printf 'subjectAltName=DNS:%s,DNS:fp-%s,DNS:fp-identity-%s\nextendedKeyUsage=serverAuth\n' "$component" "$component" "$component" > "$d/ext"
  openssl x509 -req -in "$d/csr" -CA "$root/ca/cert" -CAkey "$root/ca/key" -days 2 -extfile "$d/ext" -out "$d/tls.crt" 2>/dev/null
  rm "$d/csr" "$d/ext"
done
cp "$root/client/ca.crt" "$directories/fp-auth/identity-ca.crt"
openssl genpkey -algorithm ED25519 -out "$directories/fp-auth/proof.key" 2>/dev/null
openssl pkey -in "$directories/fp-auth/proof.key" -pubout -out "$directories/identity/proof.pub" 2>/dev/null
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=' > "$directories/fp-auth/totp-key"
openssl genpkey -algorithm ED25519 -out "$root/client/live-proof.key" 2>/dev/null
openssl genpkey -algorithm ED25519 -out "$root/client/edge-proof.key" 2>/dev/null
openssl pkey -in "$root/client/edge-proof.key" -pubout -out "$directories/identity/edge.pub" 2>/dev/null
openssl genpkey -algorithm ED25519 -out "$directories/identity/delegation.key" 2>/dev/null
openssl pkey -in "$directories/identity/delegation.key" -pubout -out "$directories/authorization/delegation.pub" 2>/dev/null
printf '%s\n' '{"fp.local.provider":{"public_key_file":"/run/fp/proof.pub","scopes":["identity:establish","identity:revoke"]},"edge":{"public_key_file":"/run/fp/edge.pub","scopes":["identity:inspect","identity:delegate","identity:revoke"]}}' > "$directories/identity/trust.json"
for tuple in authorization:authorization:check audit:audit:write; do
  component=${tuple%%:*}
  scope=${tuple#*:}
  openssl pkey -in "$root/client/live-proof.key" -pubout -out "$directories/$component/proof.pub" 2>/dev/null
  printf '{"fixture":{"public_key_file":"/run/fp/proof.pub","scopes":["%s"]}}\n' "$scope" > "$directories/$component/trust.json"
done
printf '%s\n' '{"fixture":{"public_key_file":"/run/fp/proof.pub","scopes":["authorization:check"]},"identity-delegate":{"public_key_file":"/run/fp/delegation.pub","scopes":["authorization:check"]}}' > "$directories/authorization/trust.json"
printf '%s\n' '{"allow":["contacts.read"],"deny":[]}' > "$directories/authorization/ceiling.json"
chown -R 999:999 "$directories" "$root/operator" "$root/client/live-proof.key" "$root/client/edge-proof.key"
chmod 755 "$directories"
mkdir -p "$root/client/recovery"
openssl rand -hex 24 > "$root/client/recovery/password"
openssl rand 20 | base32 > "$root/client/recovery/totp"
for index in 1 2; do
  openssl rand -base64 32 | tr '+/' '-_' | tr -d '='
done > "$root/client/recovery/codes"
chown -R 999:999 "$root/client/recovery"
