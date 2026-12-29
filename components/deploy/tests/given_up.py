"""Requests that are given up before their database statement ends must not cost a service a database connection."""
import json
import socket
import ssl
import time
from urllib.request import urlopen

import psycopg


def check(port, ca, migration, table, connections=8):
    """`table` is the one that /health/ready reads, and `connections` the size of the service's pool.

    One lost connection shows only when all are needed at once: the others go on answering until the last one is lost.
    Whether a connection is lost depends on how PostgreSQL's answers arrive, so many requests are given up first.
    """
    tls = ssl.create_default_context(cafile=ca)
    with psycopg.connect(migration, autocommit=True) as watch, psycopg.connect(migration) as lock:
        def blocked():
            return watch.execute("SELECT count(*) FROM pg_locks WHERE relation=%s::regclass AND NOT granted",
                                 (table,)).fetchone()[0]

        def give_up():
            """The most statements that waited at once for requests whose clients then leave."""
            clients, most = [], 0
            for _ in range(connections):
                client = tls.wrap_socket(socket.create_connection(("localhost", port), timeout=5), server_hostname="localhost")
                clients.append(client)
            for client in clients:
                client.sendall(b"GET /health/ready HTTP/1.1\r\nHost: localhost\r\n\r\n")
            until = time.monotonic() + 1
            while most < connections and time.monotonic() < until:
                most = max(most, blocked())
                time.sleep(.01)
            for client in clients:
                client.close()
            # PostgreSQL ends the statements with an error at its lock timeout.
            until = time.monotonic() + 10
            while blocked():
                assert time.monotonic() < until, "the statement of a given-up request does not end"
                time.sleep(.05)
            time.sleep(.2)
            return most

        lock.execute(f"LOCK TABLE {table} IN ACCESS EXCLUSIVE MODE")
        for _ in range(5):
            give_up()
        # A slow machine can need several attempts, but a lost connection never comes back.
        usable = 0
        for _ in range(10):
            usable = max(usable, give_up())
            if usable == connections:
                break
        assert usable == connections, f"only {usable} of {connections} database connections are left after given-up requests"
    with urlopen(f"https://localhost:{port}/health/ready", context=tls, timeout=10) as answer:
        assert json.load(answer) == {"status": "ready"}
    print(f"PASS all {connections} database connections still work after requests were given up at a locked {table}")
