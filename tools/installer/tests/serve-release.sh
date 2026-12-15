#!/usr/bin/env bash
# Serves DIRECTORY at https://localhost:9443/ (container fp-pages) with a certificate made for this run: the stand-in
# for the release's GitHub Pages site in CI (release.yml). Prints the certificate's path, for CURL_CA_BUNDLE.
set -euo pipefail
python_image=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
www=$(realpath "${1:?Usage: serve-release.sh DIRECTORY}")
tls=$(mktemp -d)
chmod 0755 "$tls"
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$tls:/tls" "$python_image" \
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=localhost \
    -addext subjectAltName=DNS:localhost -keyout /tls/key.pem -out /tls/cert.pem 2>/dev/null
docker run -d --name fp-pages -p 127.0.0.1:9443:9443 --user "$(id -u):$(id -g)" -v "$www:/www:ro" -v "$tls:/tls:ro" \
    "$python_image" python -c '
import functools, http.server, ssl
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory="/www")
server = http.server.ThreadingHTTPServer(("0.0.0.0", 9443), handler)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("/tls/cert.pem", "/tls/key.pem")
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()' >/dev/null
for _ in $(seq 1 30); do
    curl --cacert "$tls/cert.pem" -fsS -o /dev/null https://localhost:9443/ 2>/dev/null && break
    sleep 1
done
curl --cacert "$tls/cert.pem" -fsS -o /dev/null https://localhost:9443/
echo "$tls/cert.pem"
