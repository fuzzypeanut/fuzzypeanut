# Test-only TLS projection for the live Authorization recipient broker.
start_sharing_identity() {
    local root=$1 project=$2 network=$3 postgres=$4 python=$5
    docker run --rm --network none -v "$root:/fixtures" --entrypoint sh "$postgres" -ec '
    umask 077
    mkdir -p /fixtures/identity-tls
    cd /fixtures/identity-tls
    openssl req -new -newkey rsa:2048 -nodes -subj "/CN=identity" -keyout tls.key -out request.csr 2>/dev/null
    printf "subjectAltName=DNS:identity\nextendedKeyUsage=serverAuth\n" >ext
    openssl x509 -req -in request.csr -CA /fixtures/ca/cert -CAkey /fixtures/ca/key -CAcreateserial \
        -days 2 -extfile ext -out tls.crt 2>/dev/null
    chown -R 999:999 /fixtures/identity-tls'
    docker run -d --name "$project-identity" --network "$network" --network-alias identity --user 999:999 --read-only \
    -v "$root/identity-tls:/tls:ro" -v "$root/client/identity-names.json:/names.json:ro" \
    -v "$PWD/components/deploy/tests/sharing-identity-stub.py:/identity_stub.py:ro" \
    "$python" python -B /identity_stub.py /names.json >/dev/null
}
