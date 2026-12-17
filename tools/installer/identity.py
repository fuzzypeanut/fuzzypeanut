"""Preflight of an external OIDC identity provider (PRD 0041), before suite.sh install creates anything.

  identity.py ISSUER CLIENT_ID ADDRESS [CA_FILE]

Fetches ISSUER's discovery document over HTTPS from ADDRESS, the one approved address of the issuer's host, exactly
as the OIDC adapter will (every connection pinned to that address, the certificate checked for the issuer's host name
against CA_FILE or the public web roots). Refuses, with one stable line on standard error and exit status 1: an issuer
that is not a plain HTTPS URL with a host name, an address that is not a usable unicast IP address, a discovery
document whose issuer differs in any character, endpoints outside the issuer's origin (they would need an address that
is not approved), and a provider without the authorization code flow with PKCE S256. Standard library only.
"""
import http.client
import ipaddress
import json
import socket
import ssl
import sys
from urllib.parse import urlsplit

MAX_DOCUMENT = 256 * 1024


class Refused(Exception):
    pass


def check_issuer(issuer):
    """The issuer's origin (scheme://host:port) and host, or Refused."""
    try:
        url = urlsplit(issuer)
        port = url.port or 443
    except ValueError:
        raise Refused("OIDC_ISSUER_INVALID: the issuer is not a valid URL") from None
    if url.scheme != "https":
        raise Refused("OIDC_ISSUER_NOT_HTTPS: the issuer must be an https:// URL")
    host = url.hostname or ""
    if not host or url.username or url.password or url.query or url.fragment or issuer.endswith("#"):
        raise Refused("OIDC_ISSUER_INVALID: the issuer must be https://HOST[:PORT][/PATH] with no credentials, query or fragment")
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        raise Refused("OIDC_ISSUER_INVALID: the issuer must name its host by DNS name, not by address")
    return f"https://{host}:{port}", host, port


def check_address(address):
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        raise Refused("OIDC_EGRESS_INVALID: FP_OIDC_EGRESS must be one IP address") from None
    if ip.is_unspecified or ip.is_loopback or ip.is_multicast or ip.is_link_local or ip.is_reserved:
        raise Refused("OIDC_EGRESS_UNAPPROVED: FP_OIDC_EGRESS must be a unicast address the installation can reach, "
                      "not a loopback, link-local, multicast or reserved address")
    return str(ip)


def check_client(client):
    if not (1 <= len(client) <= 255 and client.isprintable() and not any(c.isspace() for c in client)):
        raise Refused("OIDC_CLIENT_INVALID: FP_OIDC_CLIENT_ID must be 1-255 printable characters without spaces")


def origin_of(url):
    try:
        parts = urlsplit(url)
        return f"{parts.scheme}://{parts.hostname}:{parts.port or (443 if parts.scheme == 'https' else 80)}"
    except (ValueError, TypeError, AttributeError):
        return None


def check_document(document, issuer):
    if not isinstance(document, dict):
        raise Refused("OIDC_DISCOVERY_INVALID: the discovery document is not a JSON object")
    if document.get("issuer") != issuer:
        raise Refused(f"OIDC_ISSUER_MISMATCH: the provider names its issuer {json.dumps(document.get('issuer'))}, "
                      f"not exactly {json.dumps(issuer)}")
    origin = check_issuer(issuer)[0]
    for field in ("authorization_endpoint", "token_endpoint", "jwks_uri"):
        if not isinstance(document.get(field), str):
            raise Refused(f"OIDC_DISCOVERY_INVALID: the discovery document has no {field}")
        if origin_of(document[field]) != origin:
            raise Refused(f"OIDC_ENDPOINT_UNAPPROVED: {field} is outside {origin}, which needs an address that is "
                          "not approved")
    if "code" not in (document.get("response_types_supported") or []):
        raise Refused("OIDC_CODE_FLOW_UNSUPPORTED: the provider does not offer the authorization code flow")
    if "S256" not in (document.get("code_challenge_methods_supported") or []):
        raise Refused("OIDC_PKCE_UNSUPPORTED: the provider does not advertise PKCE S256")


def fetch(issuer, address, ca_file=None):
    origin, host, port = check_issuer(issuer)
    context = ssl.create_default_context(cafile=ca_file) if ca_file else ssl.create_default_context()
    path = urlsplit(issuer).path.rstrip("/") + "/.well-known/openid-configuration"
    try:
        raw = socket.create_connection((address, port), timeout=10)
        connection = http.client.HTTPSConnection(host, port, context=context, timeout=10)
        connection.sock = context.wrap_socket(raw, server_hostname=host)
        connection.request("GET", path, headers={"Accept": "application/json", "Host": host if port == 443 else f"{host}:{port}"})
        response = connection.getresponse()
        body = response.read(MAX_DOCUMENT + 1)
    except ssl.SSLError as error:
        raise Refused(f"OIDC_TLS_REFUSED: the certificate at {address} is not valid for {host}: {error.reason}") from None
    except OSError as error:
        raise Refused(f"OIDC_UNREACHABLE: {origin} did not answer at {address}: {error}") from None
    if response.status != 200 or len(body) > MAX_DOCUMENT:
        raise Refused(f"OIDC_DISCOVERY_INVALID: {path} answered HTTP {response.status}")
    try:
        return json.loads(body)
    except ValueError:
        raise Refused("OIDC_DISCOVERY_INVALID: the discovery document is not JSON") from None


def main(argv):
    if len(argv) not in (3, 4):
        raise SystemExit(__doc__)
    issuer, client, address = argv[:3]
    try:
        check_issuer(issuer)
        check_client(client)
        address = check_address(address)
        check_document(fetch(issuer, address, argv[3] if len(argv) == 4 else None), issuer)
    except Refused as refusal:
        print(f"The identity provider was refused: {refusal}", file=sys.stderr)
        return 1
    print(f"Identity provider {issuer} answered at {address} with PKCE S256.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
