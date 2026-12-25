import importlib.util
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path


def _load_provider_module():
    # Minimal stub for hermes_cli.dashboard_auth so we can unit-test the plugin standalone.
    hermes_cli = types.ModuleType("hermes_cli")
    dashboard_auth = types.ModuleType("hermes_cli.dashboard_auth")

    class DashboardAuthProvider:
        def issued_to_native_app(self, *, token: str) -> bool:
            return False

    class InvalidCodeError(Exception):
        pass

    class RefreshExpiredError(Exception):
        pass

    class LoginStart:
        def __init__(self, **kw):
            self.__dict__.update(kw)

    class Session:
        def __init__(self, **kw):
            self.__dict__.update(kw)

    dashboard_auth.DashboardAuthProvider = DashboardAuthProvider
    dashboard_auth.InvalidCodeError = InvalidCodeError
    dashboard_auth.RefreshExpiredError = RefreshExpiredError
    dashboard_auth.LoginStart = LoginStart
    dashboard_auth.Session = Session
    hermes_cli.dashboard_auth = dashboard_auth
    sys.modules["hermes_cli"] = hermes_cli
    sys.modules["hermes_cli.dashboard_auth"] = dashboard_auth

    plugin_path = (
        Path(__file__).resolve().parents[2]
        / "container"
        / "plugins"
        / "cloudflare_access"
        / "__init__.py"
    )
    spec = importlib.util.spec_from_file_location("cf_access_plugin", plugin_path)
    mod = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(mod)
    return mod


class CloudflareAccessS2sTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.auth_file = Path(self.tmp.name) / "auth.json"
        self.identity = {
            "secret": "test-derived-secret-value-0123456789",
            "sub": "User-1",
            "email": "alice@example.com",
            "name": "Alice",
            "issuer": "https://team.cloudflareaccess.com",
        }
        self.auth_file.write_text(json.dumps(self.identity), encoding="utf-8")
        os.environ["AGENT_FLARE_AUTH_FILE"] = str(self.auth_file)
        self.mod = _load_provider_module()
        self.provider = self.mod.CloudflareAccessProvider()

    def tearDown(self):
        os.environ.pop("AGENT_FLARE_AUTH_FILE", None)
        self.tmp.cleanup()

    def test_s2s_token_admitted_and_verified(self):
        tok = self.provider._sign("s2s", 60, self.identity)
        self.assertTrue(self.provider.issued_to_native_app(token=tok))
        session = self.provider.verify_session(access_token=tok)
        self.assertIsNotNone(session)
        self.assertEqual(session.user_id, "User-1")

    def test_browser_at_token_not_admitted_as_native_app(self):
        tok = self.provider._sign("at", 60, self.identity)
        self.assertFalse(self.provider.issued_to_native_app(token=tok))
        session = self.provider.verify_session(access_token=tok)
        self.assertIsNotNone(session)

    def test_refresh_expired_wrong_sub_and_tampered_rejected(self):
        rt = self.provider._sign("rt", 60, self.identity)
        self.assertFalse(self.provider.issued_to_native_app(token=rt))
        self.assertIsNone(self.provider.verify_session(access_token=rt))

        expired = self.provider._sign("s2s", -10, self.identity)
        self.assertFalse(self.provider.issued_to_native_app(token=expired))
        self.assertIsNone(self.provider.verify_session(access_token=expired))

        wrong_sub = self.provider._sign("s2s", 60, {**self.identity, "sub": "Other-User"})
        self.assertFalse(self.provider.issued_to_native_app(token=wrong_sub))
        self.assertIsNone(self.provider.verify_session(access_token=wrong_sub))

        good = self.provider._sign("s2s", 60, self.identity)
        body, sig = good.split(".", 1)
        tampered = f"{body}.{'A' if sig[0] != 'A' else 'B'}{sig[1:]}"
        self.assertFalse(self.provider.issued_to_native_app(token=tampered))
        self.assertIsNone(self.provider.verify_session(access_token=tampered))


if __name__ == "__main__":
    unittest.main()
