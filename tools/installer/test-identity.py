"""Unit tests of the external identity provider preflight (identity.py, PRD 0041 IDP-3). No network needed."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from identity import Refused, check_address, check_client, check_document, check_issuer, fetch  # noqa: E402

ISSUER = "https://idp.example:8446/realms/household"
GOOD = {
    "issuer": ISSUER,
    "authorization_endpoint": "https://idp.example:8446/realms/household/protocol/openid-connect/auth",
    "token_endpoint": "https://idp.example:8446/realms/household/protocol/openid-connect/token",
    "jwks_uri": "https://idp.example:8446/realms/household/protocol/openid-connect/certs",
    "response_types_supported": ["code", "id_token"],
    "code_challenge_methods_supported": ["plain", "S256"],
}


class Preflight(unittest.TestCase):
    def refused(self, code, function, *args):
        with self.assertRaises(Refused) as caught:
            function(*args)
        self.assertTrue(str(caught.exception).startswith(code), str(caught.exception))

    def test_a_conforming_provider_passes(self):
        check_document(dict(GOOD), ISSUER)
        self.assertEqual(check_issuer(ISSUER), ("https://idp.example:8446", "idp.example", 8446))
        self.assertEqual(check_address("192.0.2.17"), "192.0.2.17")
        check_client("fuzzypeanut")

    def test_wrong_issuer_is_refused(self):
        for issuer in (ISSUER + "/", ISSUER.upper().replace("HTTPS", "https"), "https://other.example/realms/household"):
            self.refused("OIDC_ISSUER_MISMATCH", check_document, dict(GOOD, issuer=issuer), ISSUER)

    def test_http_issuer_is_refused(self):
        self.refused("OIDC_ISSUER_NOT_HTTPS", check_issuer, "http://idp.example/realms/household")
        self.refused("OIDC_ISSUER_NOT_HTTPS", fetch, "http://idp.example/realms/household", "192.0.2.17")

    def test_malformed_issuers_are_refused(self):
        for issuer in ("https://user:pass@idp.example", "https://idp.example/?a=b", "https://idp.example/#x",
                       "https://192.0.2.17/realms/x", "https:///realms/x"):
            self.refused("OIDC_ISSUER_INVALID", check_issuer, issuer)

    def test_unapproved_addresses_are_refused(self):
        for address in ("127.0.0.1", "0.0.0.0", "::1", "169.254.1.1", "224.0.0.1"):
            self.refused("OIDC_EGRESS_UNAPPROVED", check_address, address)
        for address in ("idp.example", "192.0.2.0/24", ""):
            self.refused("OIDC_EGRESS_INVALID", check_address, address)
        # Endpoints on another origin need an address that is not approved.
        for field in ("authorization_endpoint", "token_endpoint", "jwks_uri"):
            moved = dict(GOOD, **{field: "https://login.other.example/auth"})
            self.refused("OIDC_ENDPOINT_UNAPPROVED", check_document, moved, ISSUER)

    def test_provider_without_pkce_s256_is_refused(self):
        for methods in (None, [], ["plain"]):
            document = dict(GOOD)
            if methods is None:
                del document["code_challenge_methods_supported"]
            else:
                document["code_challenge_methods_supported"] = methods
            self.refused("OIDC_PKCE_UNSUPPORTED", check_document, document, ISSUER)
        self.refused("OIDC_CODE_FLOW_UNSUPPORTED", check_document, dict(GOOD, response_types_supported=["id_token"]), ISSUER)

    def test_invalid_client_is_refused(self):
        for client in ("", "with space", "x" * 256):
            self.refused("OIDC_CLIENT_INVALID", check_client, client)

    def test_unreachable_provider_is_refused(self):
        # TEST-NET-1 is never routed; in the network-less test container the connection fails at once.
        self.refused("OIDC_UNREACHABLE", fetch, ISSUER, "192.0.2.17")


if __name__ == "__main__":
    unittest.main(verbosity=2)
