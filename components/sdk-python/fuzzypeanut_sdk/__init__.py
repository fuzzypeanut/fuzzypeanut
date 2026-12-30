"""FuzzyPeanut wire types and an explicitly configured platform transport."""
from collections.abc import Callable, Mapping, Sequence
from http.client import HTTPException
import json
import re
import ssl
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPSHandler, HTTPRedirectHandler, ProxyHandler, Request, build_opener


from .authorization import (
    AuthorizationCheck, AuthorizationDecision, CapabilityAvailability, CapabilityStatus, EventEnvelope,
    GroupMembershipCheck, GroupMembershipDecision, ResourceReference, check_authorization,
    check_current_group_membership, SettingsPermissionCheck, check_settings_permission,
    DiagnosisGroupAccessCheck, check_diagnosis_group_access,
    ApplicationAccessCheck, ApplicationAccessDecision, check_application_access,
    AccessHold, AccessHoldAnswer, AccessHoldCheck, AccessHolds, CheckedAccessHold, DataMark, DataMarkQuestion,
    check_access_holds, open_access_holds, read_data_mark,
)
from ._wire import page_limit, pages
from . import office_resources, recipient_discovery, services, settings
from .office_resources import OfficeResources

OUTCOME_UNKNOWN = "OPERATION_OUTCOME_UNKNOWN"
MUTATIONS = frozenset({"POST", "PUT", "PATCH", "DELETE"})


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


def capability_path(capability: str, major: int, suffix: str = "") -> str:
    """The address of a capability's current provider, which the platform resolves on every request."""
    path = f"/api/v1/capabilities/{capability}/v{major}{suffix}"
    if (not re.fullmatch(r"[a-z0-9]+(?:[.-][a-z0-9]+)+", capability) or len(capability) > 128
            or type(major) is not int or not 1 <= major <= 4294967295 or suffix and not suffix.startswith("/")
            or not is_canonical_api_path(path)):
        raise ValueError("A capability ID, a major version and an absolute suffix are required")
    return path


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
                idempotency_key: str | None = None, data: bytes | None = None):
        if not is_canonical_api_path(path):
            raise ValueError("A canonical platform API path is required")
        headers = {"Accept": "application/json", "Authorization": f"Bearer {self._proof()}"}
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        elif data is not None:
            headers["Content-Type"] = "application/octet-stream"
        if idempotency_key is not None:
            headers["Idempotency-Key"] = idempotency_key
        mutation = method.upper() in MUTATIONS
        try:
            with self._transport.open(Request(self._origin + path, data, headers, method=method), timeout=4) as response:
                status = response.status
                try:
                    return json.load(response)
                except (ValueError, UnicodeError):
                    if mutation:
                        raise ApiError(status, OUTCOME_UNKNOWN, None) from None
                    raise
        except HTTPError as error:
            try:
                raw = error.read(16384)
            except (OSError, HTTPException):
                raw = b""
            finally:
                error.close()
            raise api_error(error.code, raw, mutation) from None
        except (URLError, OSError, HTTPException):
            # The request may have reached the platform; a mutation's outcome is then unknown.
            if mutation:
                raise ApiError(0, OUTCOME_UNKNOWN, None) from None
            raise

    def authorization(self, action: str, resource: ResourceReference) -> bool:
        check = AuthorizationCheck(resource.organizationId, action, resource)
        return self.check_authorization(check).decision == "allow"

    def check_authorization(self, check: AuthorizationCheck) -> AuthorizationDecision:
        return check_authorization(self.request, check)

    def check_settings_permission(self, check: SettingsPermissionCheck) -> AuthorizationDecision:
        return check_settings_permission(self.request, check)

    def check_diagnosis_group_access(self, check: DiagnosisGroupAccessCheck) -> AuthorizationDecision:
        return check_diagnosis_group_access(self.request, check)

    def check_application_access(self, check: ApplicationAccessCheck) -> ApplicationAccessDecision:
        return check_application_access(self.request, check)

    def open_access_holds(self, check: ApplicationAccessCheck) -> AccessHolds:
        return open_access_holds(self.request, check)

    def check_access_holds(self, check: AccessHoldCheck) -> AccessHoldAnswer:
        return check_access_holds(self.request, check)

    def read_data_mark(self, question: DataMarkQuestion) -> DataMark:
        return read_data_mark(self.request, question)

    def check_current_group_membership(self, check: GroupMembershipCheck) -> GroupMembershipDecision:
        return check_current_group_membership(self.request, check)


def api_error(status: int, raw: bytes, mutation: bool) -> ApiError:
    """Map a non-success response to the published error envelope fields."""
    try:
        envelope = json.loads(raw)
    except (ValueError, UnicodeError):
        envelope = None
    fields = envelope if isinstance(envelope, dict) else {}
    code = fields.get("code") if isinstance(fields.get("code"), str) else None
    request_id = fields.get("requestId") if isinstance(fields.get("requestId"), str) else None
    if code is None and mutation and status >= 500:
        code = OUTCOME_UNKNOWN
    return ApiError(status, code, request_id)


def capability_availability(name: str, effective: Sequence[CapabilityStatus]) -> CapabilityAvailability | None:
    """Return the agreed current status, or None for missing or conflicting reports."""
    reports = {status.availability for status in effective if status.capability == name}
    return reports.pop() if len(reports) == 1 else None


def allows_optional_contribution(
    required: Sequence[str], effective: Sequence[CapabilityStatus]
) -> bool:
    """Require a current available decision for each optional capability."""
    return all(capability_availability(name, effective) == CapabilityAvailability.AVAILABLE
               for name in required)
