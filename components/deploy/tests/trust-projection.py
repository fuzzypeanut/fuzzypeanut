# Run only in the disposable Kubernetes trust-projection qualification.
import os
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
from pathlib import Path
import socket
import ssl
import sys
import time

host = os.environ.get("FP_TEST_TLS_NAME", "fp-identity-identity")
tokens = json.loads(Path("/keys/tokens.json").read_text())
tls = ssl.create_default_context(cafile="/keys/ca.crt")

class Connection(http.client.HTTPSConnection):
    def connect(self):
        address, _, port = self.backend.partition(":")
        self.sock = tls.wrap_socket(socket.create_connection((address, int(port or "8443")), timeout=3),
                                    server_hostname=host)

def check(endpoint, token):
    conn = Connection(host, 8443, timeout=2, context=tls)
    conn.backend = endpoint
    try:
        conn.request("POST", "/internal/v1/identity/sessions/lookup", "{}",
                     {"Authorization": "Bearer "+token, "Content-Type":"application/json"})
        return conn.getresponse().status
    finally:
        conn.close()

def current_proofs():
    current = int(time.time())
    candidates = [entry for entry in tokens if entry[0] <= current < entry[0] + 30]
    if not candidates:
        raise RuntimeError("no current synthetic proof")
    return candidates[-1][1:]


if len(sys.argv) > 1 and sys.argv[1].startswith("expect="):
    expected = tuple(map(int, sys.argv[1].removeprefix("expect=").split(",")))
    endpoints = sys.argv[2:]
    old, new = current_proofs()

    def read(index):
        start = time.perf_counter()
        endpoint = endpoints[index % len(endpoints)]
        observed = check(endpoint, old), check(endpoint, new)
        return observed, (time.perf_counter() - start)*1000

    with ThreadPoolExecutor(max_workers=8) as pool:
        observed = list(pool.map(read, range(16)))
    assert all(pair == expected for pair, _ in observed), observed
    times = sorted(duration for _, duration in observed)
    print(f"PASS {len(observed)*2} concurrent responses {expected}, "
          f"paired median {times[7]:.2f} ms, maximum {times[-1]:.2f} ms")
    raise SystemExit(0)

last = None
started = time.monotonic()
while time.monotonic() - started < 125:
    current = int(time.time())
    matching = [entry for entry in tokens if entry[0] <= current < entry[0]+30]
    if matching:
        _, old, new = matching[-1]
        check_start = time.perf_counter()
        try:
            result = tuple((check(ip, old), check(ip, new)) for ip in sys.argv[1:])
        except (TimeoutError, ConnectionRefusedError):
            time.sleep(.25)
            continue
        if result != last:
            print(time.time_ns(), result, f"sample_ms={(time.perf_counter()-check_start)*1000:.2f}", flush=True)
            last = result
        if all(pair == (401,400) for pair in result):
            break
    time.sleep(.25)
else:
    raise SystemExit("projection did not converge")
