"""Calls between applications, contracts/services/v1.md.

The workload signs every request with its own key, which stays with the application: `sign` gets the bytes and
returns the Ed25519 signature. All functions block; call them in a worker thread from asynchronous code. The SDK
repeats nothing.
"""
from base64 import urlsafe_b64decode, urlsafe_b64encode
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field, replace
from hashlib import sha256
from http.client import HTTPException, HTTPSConnection
import json
import random
import re
import ssl
import time
from typing import Literal, NoReturn
from urllib.parse import urlsplit
from uuid import UUID, uuid4

CALL_SCOPE = "authorization:service-call"
CHECK_SCOPE = "authorization:service-check"
TOKEN_HEADER = "X-FP-Service-Call"
MAX_BODY = MAX_ANSWER = 4 * 1024 * 1024
# How long a verification or a state answer may be relied on, counted from the moment the question was sent.
VALID_SECONDS = 4.0
METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE"})
# A little more than the platform's own limits, so that its answer arrives and not a timeout here.
GRANT_SECONDS, MEMBER_SECONDS, QUESTION_SECONDS = 22.0, 7.0, 4.0
_ID = re.compile(r"[A-Za-z0-9._:-]{1,128}")
_TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
_HEADER = re.compile(r"[!-~](?:[ -~]*[!-~])?")
_CODE = re.compile(r"[A-Z][A-Z_]{0,63}")
_parent: ContextVar[str | None] = ContextVar("fp_parent_call", default=None)


class ServiceError(Exception):
    """An answer of the platform instead of the provider's. `kind` decides what the caller may do next."""
    kind: Literal["retry", "unavailable", "refused", "unknown"]

    def __init__(self, code: str, retry_after: int | None = None):
        super().__init__(code)
        self.code = code
        self.retry_after = retry_after


class Retry(ServiceError):
    """The provider did not get the request. Try again later, and wait longer each time: see `retry_pause`."""
    kind = "retry"


class Unavailable(ServiceError):
    """The provider cannot take calls now and did not get the request."""
    kind = "unavailable"


class Refused(ServiceError):
    """A decision. Repeating the same request does not help."""
    kind = "refused"


class Unknown(ServiceError):
    """The provider may have acted. Repeat only what the interface allows, with the same operation ID."""
    kind = "unknown"


_KINDS = {item.kind: item for item in (Retry, Unavailable, Refused, Unknown)}


@dataclass(frozen=True)
class Provider:
    plugin_id: str
    name: str
    version: str


@dataclass(frozen=True)
class Grant:
    grant_id: str
    revision: int
    destination_id: str
    direction: Literal["call", "return"]


@dataclass(frozen=True)
class ServiceCall:
    """Who calls, as Authorization answered. It has a member or a grant, never both."""
    call_id: str
    depth: int
    organization_id: str
    caller_plugin_id: str
    interface: str
    major: int
    member_id: str | None
    grant: Grant | None
    valid_until: float = field(compare=False)

    @property
    def current(self) -> bool:
        """False once a lasting effect needs `grant_states` first."""
        return time.monotonic() < self.valid_until


@dataclass(frozen=True)
class GrantState:
    grant_id: str
    state: Literal["requested", "valid", "paused", "withdrawn", "unknown"]
    reason: str | None
    revision: int | None = None
    # What the grant is for. Compare it with your own record; all of it is None for an unknown grant.
    consumer: str | None = None
    provider: str | None = None
    interface: str | None = None
    major: int | None = None
    destination_id: str | None = None
    directions: tuple[str, ...] | None = None


@dataclass(frozen=True)
class GrantStates:
    application_active: bool
    grants: tuple[GrantState, ...]
    valid_until: float = field(compare=False)

    @property
    def current(self) -> bool:
        return time.monotonic() < self.valid_until

    def allows(self, grant_id: str) -> bool:
        """Whether this application may act for the grant at this moment."""
        return self.current and self.application_active and any(
            item.grant_id == grant_id and item.state == "valid" for item in self.grants)


@dataclass(frozen=True)
class Answer:
    """An answer of the provider, with whatever status it chose."""
    status: int
    body: bytes
    content_type: str | None
    content_range: str | None
    retry_after: str | None

    def json(self):
        return json.loads(self.body)


def retry_pause(attempt: int, error: ServiceError | None = None) -> float:
    """Seconds to wait after the given number of failures in a row, from about 1 second to 5 minutes."""
    pause = min(300.0, 2.0 ** min(max(attempt, 1) - 1, 9)) * random.uniform(0.75, 1.25)
    return max(pause, float(error.retry_after or 0)) if error else pause


@contextmanager
def handling(call: ServiceCall) -> Iterator[None]:
    """Calls made inside name this one as their parent. asyncio.to_thread keeps it; a thread of your own does not."""
    mark = _parent.set(call.call_id)
    try:
        yield
    finally:
        _parent.reset(mark)


def content_digest(data: bytes) -> str:
    return _encode(sha256(data).digest())


def command_digest(method: str, target: str, body_digest: str, delegation: str | None, parent: str | None) -> str:
    """The text that a proof covers, as in contracts/fixtures/service-call-vectors.json."""
    member = content_digest(delegation.encode()) if delegation is not None else ""
    return content_digest("\n".join(
        ("fp.service-call.v1", method, target, body_digest, member, parent or "")).encode())


class Services:
    """`services_origin` is `services.origin` of application.json. Without it every call ends with `Unavailable`."""

    def __init__(self, workload_identity: str, sign: Callable[[bytes], bytes], *, authorization_origin: str,
                 services_origin: str | None, cafile: str):
        self._identity = workload_identity
        self._sign = sign
        self._authorization = _origin(authorization_origin)
        self._services = _origin(services_origin) if services_origin is not None else None
        self._tls = ssl.create_default_context(cafile=cafile)

    @classmethod
    def from_application(cls, application: Mapping, sign: Callable[[bytes], bytes], *, cafile: str) -> "Services":
        """From the parsed application.json, whose `services` entry is optional."""
        entry = application.get("services")
        return cls(application["workloadIdentity"], sign, authorization_origin=application["authorizationOrigin"],
                   services_origin=entry["origin"] if entry is not None else None, cafile=cafile)

    # For the application that calls

    def providers(self, interface: str, major: int) -> list[Provider]:
        """The providers of an interface that this application's manifest consumes."""
        value = self._question("providers", {"interface": _identifier(interface), "major": _major(major)})
        try:
            return [Provider(_text(item["pluginId"]), _text(item["name"]), _text(item["version"]))
                    for item in value["providers"]]
        except (KeyError, TypeError, ValueError):
            raise Retry("PLATFORM_UNAVAILABLE") from None

    def grant_states(self, grant_ids: Sequence[str]) -> GrantStates:
        """The state of up to 100 grants. A failure says nothing about any grant."""
        ids = [str(UUID(item)) for item in grant_ids]
        if len(ids) > 100 or len(set(ids)) != len(ids):
            raise ValueError("At most 100 different grants")
        asked = time.monotonic()
        value = self._question("grants/state", {"grantIds": ids})
        try:
            states = tuple(map(_grant_state, value["grants"]))
            if [item.grant_id for item in states] != ids or not isinstance(value["applicationActive"], bool):
                raise ValueError
            return GrantStates(value["applicationActive"], states, asked + VALID_SECONDS)
        except (AttributeError, KeyError, TypeError, ValueError):
            raise Retry("PLATFORM_UNAVAILABLE") from None

    def call(self, grant_id: str, method: str, operation: str, *, body: bytes = b"", content_type: str | None = None,
             accept: str = "application/json", idempotency_key: str | None = None) -> Answer:
        """A call without a member. The provider uses the same function for the interface's return operations."""
        target = f"/internal/v1/services/grants/{UUID(grant_id)}{_operation(operation)}"
        return self._call(method, target, body, content_type, accept, idempotency_key, None, GRANT_SECONDS)

    def call_for_member(self, delegation: str, provider_id: str, interface: str, major: int, method: str,
                        operation: str, *, body: bytes = b"", content_type: str | None = None,
                        accept: str = "application/json", idempotency_key: str | None = None) -> Answer:
        """A call for the member whose request is being handled. `delegation` is the proof that came with it."""
        if not delegation:
            raise ValueError("The member's delegation is required")
        target = (f"/internal/v1/services/member/{_identifier(provider_id)}/{_identifier(interface)}"
                  f"/v{_major(major)}{_operation(operation)}")
        return self._call(method, target, body, content_type, accept, idempotency_key, delegation, MEMBER_SECONDS)

    # For the application that is called

    def verify(self, token: str | None, method: str, operation: str, body: bytes,
               authorization: str | None = None) -> ServiceCall:
        """Ask who calls, before anything is read or written.

        `token` is the X-FP-Service-Call header, `operation` the path below the offered route with its query, `body`
        the bytes that arrived and `authorization` the Authorization header. Refused means no. Retry means that
        nothing was decided: answer 503. For a member, check the delegation as in every other request as well.
        """
        if not isinstance(token, str) or not _TOKEN.fullmatch(token) or method not in METHODS:
            raise Refused("CALL_DENIED")
        data = _json({"token": token, "method": method, "operation": operation, "contentDigest": content_digest(body)})
        asked = time.monotonic()
        try:
            status, _, raw = self._exchange(
                self._authorization, "POST", "/api/v1/authorization/service-calls/verify",
                {"Authorization": "Bearer " + self._proof(CHECK_SCOPE, content_digest(data)),
                 "Content-Type": "application/json", "Accept": "application/json"}, data, QUESTION_SECONDS)
        except (OSError, HTTPException, _TooLarge):
            raise Retry("PLATFORM_UNAVAILABLE") from None
        if status in (400, 403):
            raise Refused("CALL_DENIED")
        try:
            if status != 200:
                raise ValueError
            call = _service_call(json.loads(raw), asked + VALID_SECONDS)
        except (AttributeError, KeyError, TypeError, ValueError):
            raise Retry("PLATFORM_UNAVAILABLE") from None
        # A member's call has that member's delegation, and a call by grant has none.
        if (_subject(authorization) if authorization is not None else None) != call.member_id:
            raise Refused("CALL_DENIED")
        return call

    # Transport

    def _call(self, method: str, target: str, body: bytes, content_type: str | None, accept: str,
              idempotency_key: str | None, delegation: str | None, seconds: float) -> Answer:
        if method not in METHODS or len(body) > MAX_BODY:
            raise ValueError("An allowed method and a body of at most 4 MiB are required")
        if not all(_HEADER.fullmatch(value) for value in (accept, content_type, idempotency_key) if value is not None):
            raise ValueError("A header has printable ASCII characters only")
        headers = {"Accept": accept}
        if content_type is not None:
            headers["Content-Type"] = content_type
        if idempotency_key is not None:
            headers["Idempotency-Key"] = idempotency_key
        status, answer, raw = self._send(method, target, headers, body, delegation, seconds)
        if answer.get("x-fp-service-result") == "provider":
            return Answer(status, raw, answer.get("content-type"), answer.get("content-range"),
                          answer.get("retry-after"))
        _failure(raw)

    def _question(self, path: str, value: object):
        body = _json(value)
        headers = {"Accept": "application/json", "Content-Type": "application/json"}
        try:
            status, _, raw = self._send("POST", "/internal/v1/services/" + path, headers, body, None, QUESTION_SECONDS)
            if status != 200:
                _failure(raw)
        except Unknown:
            raise Retry("PLATFORM_UNAVAILABLE") from None  # A question changes nothing.
        try:
            return json.loads(raw)
        except ValueError:
            raise Retry("PLATFORM_UNAVAILABLE") from None

    def _send(self, method: str, target: str, headers: dict[str, str], body: bytes, delegation: str | None,
              seconds: float) -> tuple[int, dict[str, str], bytes]:
        if self._services is None:
            raise Unavailable("PROVIDER_UNAVAILABLE")
        parent, digest = _parent.get(), content_digest(body)
        headers["X-FP-Content-Digest"] = digest
        if delegation is not None:
            headers["X-FP-Delegation"] = delegation
        if parent is not None:
            headers["X-FP-Parent-Call"] = parent
        proof = self._proof(CALL_SCOPE, command_digest(method, target, digest, delegation, parent))
        headers["Authorization"] = "Bearer " + proof
        try:
            return self._exchange(self._services, method, target, headers, body, seconds)
        except _NotSent:
            raise Retry("PLATFORM_UNAVAILABLE") from None
        except (OSError, HTTPException, _TooLarge):
            raise Unknown("OUTCOME_UNKNOWN") from None

    def _proof(self, scope: str, digest: str) -> str:
        now = int(time.time())
        text = _encode(_json({"alg": "EdDSA", "typ": "JWT"})) + "." + _encode(_json({
            "iss": self._identity, "sub": self._identity, "aud": "fp.authorization", "scope": scope, "iat": now,
            "nbf": now, "exp": now + 5, "jti": str(uuid4()), "command_digest": digest}))
        return text + "." + _encode(self._sign(text.encode()))

    def _exchange(self, origin: tuple[str, int], method: str, target: str, headers: dict[str, str], body: bytes,
                  seconds: float) -> tuple[int, dict[str, str], bytes]:
        """One request on a connection of its own, without proxies and redirects, and with one limit for all of it."""
        end = time.monotonic() + seconds
        connection = HTTPSConnection(*origin, timeout=min(seconds, 4.0), context=self._tls)
        try:
            try:
                connection.connect()
            except (OSError, HTTPException):
                raise _NotSent from None
            transport = connection.sock
            transport.settimeout(_left(end))
            connection.request(method, target, body or None, headers)
            transport.settimeout(_left(end))
            response = connection.getresponse()
            data = bytearray()
            # http.client closes the socket itself after the last byte of an answer that ends the connection.
            while not response.isclosed():
                transport.settimeout(_left(end))
                part = response.read1(65536)
                if not part:
                    break
                data += part
                if len(data) > MAX_ANSWER:
                    raise _TooLarge
            # read1 ends without an error when a connection breaks off before the stated length.
            length = response.getheader("Content-Length")
            if length is not None and int(length) != len(data):
                raise HTTPException("The answer is incomplete")
            return response.status, {key.lower(): value for key, value in response.getheaders()}, bytes(data)
        except ValueError:
            raise HTTPException("The answer is invalid") from None
        finally:
            connection.close()


class _NotSent(OSError):
    pass


class _TooLarge(Exception):
    pass


def _left(end: float) -> float:
    left = end - time.monotonic()
    if left <= 0:
        raise TimeoutError
    return left


def _failure(raw: bytes) -> NoReturn:
    """An answer that is not clearly the platform's own says nothing about what happened."""
    try:
        value = json.loads(raw)
        kind, code, after = _KINDS[value["class"]], value["code"], value.get("retryAfterSeconds")
        if not _CODE.fullmatch(code) or after is not None and (type(after) is not int or not 1 <= after <= 3600):
            raise ValueError
    except (AttributeError, KeyError, TypeError, ValueError):
        raise Unknown("OUTCOME_UNKNOWN") from None
    raise kind(code, after)


def _service_call(value: Mapping, valid_until: float) -> ServiceCall:
    member, grant = value.get("memberId"), value.get("grant")
    if (member is None) == (grant is None) or type(value["depth"]) is not int or not 1 <= value["depth"] <= 3:
        raise ValueError
    if grant is not None:
        if grant["direction"] not in ("call", "return") or type(grant["revision"]) is not int:
            raise ValueError
        grant = Grant(str(UUID(grant["grantId"])), grant["revision"], _identifier(grant["destinationId"]),
                      grant["direction"])
    return ServiceCall(str(UUID(value["callId"])), value["depth"], _identifier(value["organizationId"]),
                       _identifier(value["callerPluginId"]), _identifier(value["interface"]), _major(value["major"]),
                       str(UUID(member)) if member is not None else None, grant, valid_until)


def _grant_state(value: Mapping) -> GrantState:
    state = GrantState(str(UUID(value["grantId"])), _state(value["state"]), value.get("reason"))
    if state.state == "unknown":
        return state
    directions = tuple(value["directions"])
    if directions not in (("call",), ("call", "return")) or type(value["revision"]) is not int:
        raise ValueError
    return replace(state, revision=value["revision"], consumer=_identifier(value["consumer"]),
                   provider=_identifier(value["provider"]), interface=_identifier(value["interface"]),
                   major=_major(value["major"]), destination_id=_identifier(value["destinationId"]), directions=directions)


def _subject(authorization: str) -> str:
    """The unverified subject of a delegation, only to compare it with the verified member."""
    try:
        part = authorization.removeprefix("Bearer ").split(".")[1]
        return str(UUID(json.loads(urlsafe_b64decode(part + "=" * (-len(part) % 4)))["sub"]))
    except (AttributeError, IndexError, KeyError, TypeError, ValueError):
        raise Refused("CALL_DENIED") from None


def _origin(value: str) -> tuple[str, int]:
    parts = urlsplit(value)
    if (parts.scheme != "https" or not parts.hostname or parts.username or parts.password
            or parts.path not in ("", "/") or parts.query or parts.fragment):
        raise ValueError("An HTTPS platform origin is required")
    return parts.hostname, parts.port or 443


def _operation(value: str) -> str:
    from . import is_canonical_api_path
    if not value.startswith("/") or not is_canonical_api_path("/api/v1" + value):
        raise ValueError("A canonical operation path is required")
    return value


def _identifier(value: object) -> str:
    if not isinstance(value, str) or not _ID.fullmatch(value) or value in (".", ".."):
        raise ValueError("An identifier is required")
    return value


def _major(value: object) -> int:
    if type(value) is not int or not 1 <= value <= 9999:
        raise ValueError("A major version is required")
    return value


def _state(value: object) -> str:
    if value not in ("requested", "valid", "paused", "withdrawn", "unknown"):
        raise ValueError
    return value


def _text(value: object) -> str:
    if not isinstance(value, str):
        raise ValueError
    return value


def _json(value: object) -> bytes:
    return json.dumps(value, separators=(",", ":")).encode()


def _encode(value: bytes) -> str:
    return urlsafe_b64encode(value).decode().rstrip("=")
