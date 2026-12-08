"""FuzzyPeanut wire types and an explicitly configured platform transport."""
from collections.abc import Callable, Mapping, Sequence
import json
import ssl
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPSHandler, HTTPRedirectHandler, ProxyHandler, Request, build_opener


from .authorization import (
    AuthorizationCheck, AuthorizationDecision, CapabilityAvailability, CapabilityStatus, EventEnvelope,
    ResourceReference, check_authorization,
)


class ApiError(Exception):
    def __init__(self, status: int, code: str | None, request_id: str | None):
        super().__init__(code or f"HTTP {status}")
        self.status = status
        self.code = code
        self.request_id = request_id


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def is_canonical_api_path(path: str) -> bool:
    """Validate a canonical relative platform path before accessing credentials."""
    raw, *_ = path.split("?", maxsplit=1)
    return (raw.startswith("/api/v1/") and "%" not in raw and "#" not in path and "\\" not in path
            and not any(ord(character) <= 32 or ord(character) == 127 for character in path)
            and all(part not in ("", ".", "..") for part in raw[1:].split("/")))


class Client:
    def __init__(self, origin: str, proof: Callable[[], str], *, cafile: str):
        endpoint = urlsplit(origin)
        if (endpoint.scheme != "https" or not endpoint.hostname or endpoint.username or endpoint.password
                or endpoint.path not in ("", "/") or endpoint.query or endpoint.fragment):
            raise ValueError("An HTTPS platform origin is required")
        self._origin = origin.rstrip("/")
        self._proof = proof
        self._transport = build_opener(ProxyHandler({}),
                                       HTTPSHandler(context=ssl.create_default_context(cafile=cafile)),
                                       NoRedirect())

    def request(self, path: str, *, method: str = "GET", body: Mapping | None = None,
                idempotency_key: str | None = None):
        if not is_canonical_api_path(path):
            raise ValueError("A canonical platform API path is required")
        headers = {"Accept": "application/json", "Authorization": f"Bearer {self._proof()}"}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        if idempotency_key is not None:
            headers["Idempotency-Key"] = idempotency_key
        try:
            with self._transport.open(Request(self._origin + path, data, headers, method=method), timeout=4) as response:
                return json.load(response)
        except HTTPError as error:
            try:
                envelope = json.loads(error.read(16384))
            except (ValueError, UnicodeError):
                envelope = None
            finally:
                error.close()
            fields = envelope if isinstance(envelope, dict) else {}
            raise ApiError(error.code, fields.get("code"), fields.get("requestId")) from None

    def authorization(self, action: str, resource: ResourceReference) -> bool:
        check = AuthorizationCheck(resource.organizationId, action, resource)
        return self.check_authorization(check).decision == "allow"

    def check_authorization(self, check: AuthorizationCheck) -> AuthorizationDecision:
        return check_authorization(self.request, check)


def allows_optional_contribution(
    required: Sequence[str], effective: Sequence[CapabilityStatus]
) -> bool:
    """Require a current available decision for each optional capability."""
    available = {status.capability for status in effective
                 if status.availability == CapabilityAvailability.AVAILABLE}
    blocked = {status.capability for status in effective
               if status.availability != CapabilityAvailability.AVAILABLE}
    return all(capability in available and capability not in blocked for capability in required)
