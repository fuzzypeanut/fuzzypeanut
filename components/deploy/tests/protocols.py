"""Exercise deployment TLS endpoints with real protocol clients and disposable data."""
import argparse
import re
import socket
import ssl
import time
from functools import partial
from pathlib import Path
from urllib.request import urlopen
from uuid import uuid4

import grpc
import pika
import redis
from opentelemetry.proto.collector.metrics.v1 import metrics_service_pb2 as export
from opentelemetry.proto.collector.metrics.v1.metrics_service_pb2_grpc import MetricsServiceStub
from opentelemetry.proto.metrics.v1 import metrics_pb2 as metrics

CERTS = Path("/fixture")


def expect_error(operation, error, check=lambda exc: True):
    try:
        operation()
    except error as exc:
        if check(exc):
            return
        raise
    raise AssertionError("Operation unexpectedly succeeded")


def wait_for(operation):
    deadline = time.monotonic() + 35
    while True:
        try:
            return operation()
        except (OSError, redis.ConnectionError, pika.exceptions.AMQPConnectionError):
            if time.monotonic() >= deadline:
                raise
            time.sleep(1)


def tls_context():
    context = ssl.create_default_context(cafile=str(CERTS / "ca.crt"))
    context.load_cert_chain(CERTS / "tls.crt", CERTS / "tls.key")
    return context


def rabbit(host):
    password = (CERTS / "rabbit-password").read_text()
    def connect(secret=password, vhost="fixture"):
        return pika.BlockingConnection(pika.ConnectionParameters(
            host, 5671, vhost, pika.PlainCredentials("fixture", secret),
            ssl_options=pika.SSLOptions(tls_context(), host), stack_timeout=6,
        ))

    with wait_for(connect) as connection:
        channel = connection.channel()
        channel.exchange_declare("fixture.exchange")
        channel.queue_declare("fixture.queue", durable=True)
        channel.queue_bind("fixture.queue", "fixture.exchange", "message")
        channel.confirm_delivery()
        channel.basic_publish("fixture.exchange", "message", b"protocol-fixture", mandatory=True)
        _, _, body = channel.basic_get("fixture.queue", auto_ack=True)
        assert body == b"protocol-fixture"

        # A denied operation closes its channel. Test each on a fresh one.
        denied = (
            lambda ch: ch.basic_publish("other.exchange", "message", b"denied"),
            lambda ch: ch.basic_consume("other.queue", lambda *_: None),
        )
        for operation in denied:
            ch = connection.channel()
            ch.confirm_delivery()
            expect_error(partial(operation, ch), pika.exceptions.ChannelClosedByBroker,
                         lambda exc: exc.reply_code == 403)
    expect_error(partial(connect, "invalid"), pika.exceptions.ProbableAuthenticationError)
    expect_error(partial(connect, vhost="other"),
                 (pika.exceptions.ProbableAccessDeniedError, pika.exceptions.ConnectionClosedByBroker))
    with socket.create_connection((host, 5671), timeout=3) as stream:
        stream.sendall(b"AMQP\x00\x00\x09\x01")
        try:
            reply = stream.recv(64)
        except ConnectionResetError:
            reply = b""
        # An empty stream or TLS error record is acceptable, an AMQP method is not.
        assert not reply or reply[0] == 21, reply[:8]
    print("PASS RabbitMQ encrypted publish/consume, access refusals, vhost isolation, bad password and plaintext")


def cache(host, cache_port):
    password = (CERTS / "redis-password").read_text()
    def client(secret=password, trusted=True):
        pair = {"ssl_certfile": str(CERTS / "tls.crt"), "ssl_keyfile": str(CERTS / "tls.key")}
        return redis.Redis(host=host, port=cache_port, username="fixture", password=secret,
                           ssl=True, ssl_ca_certs=str(CERTS / "ca.crt"), ssl_check_hostname=True,
                           socket_timeout=3, **(pair if trusted else {}))

    with client() as connection:
        wait_for(connection.ping)
        connection.set("fixture:allowed", "value")
        assert connection.get("fixture:allowed") == b"value"
        lock = f"fixture:lock:{uuid4().hex}"
        assert connection.set(lock, "owner", nx=True, ex=20)
        assert not connection.set(lock, "other", nx=True, ex=20)
        assert connection.execute_command("INCR", "fixture:sequence") > 0
        with connection.pubsub() as listener:
            listener.subscribe("fixture:channel")
            assert listener.get_message(timeout=3)["type"] == "subscribe"
            assert connection.publish("fixture:channel", "fixture") == 1
            assert listener.get_message(timeout=3)["data"] == b"fixture"
        for operation in (
            partial(connection.set, "other:key", "denied"),
            partial(connection.get, "other:key"),
            partial(connection.publish, "other:channel", "denied"),
            partial(connection.config_get, "*"),
        ):
            expect_error(operation, redis.exceptions.NoPermissionError)
    expect_error(client("invalid").ping, redis.AuthenticationError)
    expect_error(client(trusted=False).ping, redis.ConnectionError)
    print("PASS cache TLS, credentials, key/channel ACLs, admin denial, pub/sub, INCR and SET NX EX")


def collector(host):
    target = f"{host}:4317"
    def credentials(prefix):
        return grpc.ssl_channel_credentials(
            (CERTS / "ca.crt").read_bytes(), (CERTS / (prefix + ".key")).read_bytes(),
            (CERTS / (prefix + ".crt")).read_bytes(),
        )

    now = time.time_ns()
    request = export.ExportMetricsServiceRequest(resource_metrics=[
        metrics.ResourceMetrics(scope_metrics=[metrics.ScopeMetrics(metrics=[
            metrics.Metric(name="fp_protocol_fixture", gauge=metrics.Gauge(data_points=[
                metrics.NumberDataPoint(time_unix_nano=now, as_int=42)
            ]))
        ])])
    ])
    with grpc.secure_channel(target, credentials("tls")) as channel:
        grpc.channel_ready_future(channel).result(timeout=35)
        response = MetricsServiceStub(channel).Export(request, timeout=5)
        assert response.partial_success.rejected_data_points == 0
    deadline = time.monotonic() + 15
    while True:
        with urlopen(f"https://{host}:9464/metrics", context=tls_context(), timeout=4) as reply:
            if re.search(r"^fp_protocol_fixture(?:\{[^\n]*\})?\s+42(?:\.0+)?(?:\s|$)",
                         reply.read().decode(), flags=re.MULTILINE):
                break
        assert time.monotonic() < deadline, "Metric not exported"
        time.sleep(0.5)
    for channel in (grpc.secure_channel(target, credentials("untrusted")),
                    grpc.insecure_channel(target)):
        with channel:
            expect_error(partial(MetricsServiceStub(channel).Export, request, timeout=4),
                         grpc.RpcError, lambda exc: exc.code() == grpc.StatusCode.UNAVAILABLE)
    print("PASS actual OTLP metric ingested and scraped; untrusted certificate and plaintext denied")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("service", choices=["rabbitmq", "redis", "otel", "all"])
    parser.add_argument("--prefix", default="")
    parser.add_argument("--cache-port", type=int, default=6379)
    args = parser.parse_args()
    for name, test in (("rabbitmq", rabbit), ("redis", partial(cache, cache_port=args.cache_port)),
                       ("otel", collector)):
        if args.service in (name, "all"):
            test(args.prefix + name)


if __name__ == "__main__":
    main()
