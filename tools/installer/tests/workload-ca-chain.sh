#!/usr/bin/env bash
# The installation CA admits exactly one intermediate (RFC 5280 path length 1): a workload CA (pathlen:0) issued under
# it, and a workload certificate from that, verify with OpenSSL's strict X.509 checks; a CA below the workload CA does
# not. Usage: workload-ca-chain.sh SECRETS_DIR IMAGE. Uses throwaway keys in a network-less container and changes
# nothing in the installation.
set -euo pipefail
secrets=${1:?secrets directory} image=${2:?image with openssl}
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" \
    --tmpfs /tmp:rw,nosuid,nodev,size=4m,mode=1777 -v "$secrets/ca:/ca:ro" -w /tmp "$image" sh -ec '
    openssl x509 -in /ca/cert.crt -noout -ext basicConstraints | grep -q "CA:TRUE, pathlen:1"
    issue() { # NAME ISSUER EXTENSIONS
        openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$1" -keyout "$1.key" -out "$1.csr" 2>/dev/null
        printf "$3" >"$1.ext"
        openssl x509 -req -in "$1.csr" -CA "$2.crt" -CAkey "$2.key" -set_serial "0x$(openssl rand -hex 16)" -days 1 \
            -extfile "$1.ext" -out "$1.crt" 2>/dev/null
    }
    cp /ca/cert.crt installation.crt
    ln -s /ca/private.key installation.key
    ca="basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n"
    issue workload installation "$ca"
    issue leaf workload "subjectAltName=DNS:fp-workload\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nauthorityKeyIdentifier=keyid\n"
    openssl verify -x509_strict -purpose sslserver -CAfile installation.crt -untrusted workload.crt leaf.crt
    issue below workload "$ca"
    issue deep below "subjectAltName=DNS:fp-deep\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n"
    if cat workload.crt below.crt >chain.crt && openssl verify -x509_strict -CAfile installation.crt -untrusted chain.crt deep.crt 2>/dev/null; then
        echo "a second intermediate level verified" >&2; exit 1
    fi'
