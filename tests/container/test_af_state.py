"""Run with the image's Python: see tests/container/run.sh."""
import base64
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import threading
import unittest
from pathlib import Path

sys.path.insert(0, os.environ.get("AF_STATE_LIB", "/usr/local/lib"))  # the repo copy in CI
import af_state  # noqa: E402


def b64(text):
    return base64.b64encode(text.encode()).decode()


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        self.stage = Path(self.tmp.name) / "stage"
        self.home.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def bundle(self, **fields):
        path = Path(self.tmp.name) / "bundle.json"
        path.write_text(json.dumps(fields))
        return af_state.apply(self.home, path)


class Hydrated(Base):
    def setUp(self):
        super().setUp()
        (self.home / "config.yaml").write_text("a: 1\n")


class EmptyHome(Base):
    def test_a_home_that_is_gone_or_empty_is_never_snapshotted(self):
        for home in (self.home / "gone", self.home):
            with self.assertRaises(RuntimeError):
                af_state.stage(home, Path(self.tmp.name) / "stage")

    def test_an_empty_backup_fails_verification(self):
        restored = Path(self.tmp.name) / "restored"
        restored.mkdir()
        (restored / af_state.MANIFEST).write_text(json.dumps({"files": 0, "bytes": 0, "databases": []}))
        result = af_state.verify(restored)
        self.assertFalse(result["ok"])
        self.assertIn("config.yaml missing", result["problems"])


class Stage(Hydrated):
    def test_leaves_out_secrets_and_junk_keeps_the_rest(self):
        (self.home / "config.yaml").write_text("a: 1\n")
        (self.home / ".env").write_text("KEY=secret\n")
        (self.home / "auth.json").write_text("{}")
        (self.home / "webapp").mkdir()
        (self.home / "webapp/session-token").write_text("t")
        (self.home / "logs").mkdir()
        (self.home / "logs/big.log").write_text("x" * 1000)
        (self.home / "skills/a").mkdir(parents=True)
        (self.home / "skills/a/SKILL.md").write_text("s")
        (self.home / "gateway.pid").write_text("1")
        manifest = af_state.stage(self.home, self.stage)
        names = {str(p.relative_to(self.stage)) for p in self.stage.rglob("*") if p.is_file()}
        self.assertEqual(names, {"config.yaml", "skills/a/SKILL.md", af_state.MANIFEST})
        self.assertEqual(manifest["files"], 2)

    def test_copies_a_wal_database_while_it_is_being_written(self):
        db = self.home / "state.db"
        live = sqlite3.connect(db, check_same_thread=False)
        live.execute("PRAGMA journal_mode=WAL")
        live.execute("CREATE TABLE t (n INTEGER)")
        live.commit()
        stop = threading.Event()

        def writer():
            n = 0
            while not stop.is_set():
                live.execute("INSERT INTO t VALUES (?)", (n,))
                live.commit()
                n += 1

        thread = threading.Thread(target=writer)
        thread.start()
        try:
            for _ in range(5):
                manifest = af_state.stage(self.home, self.stage)
                self.assertEqual(manifest["databases"], ["state.db"])
                self.assertFalse((self.stage / "state.db-wal").exists())
                self.assertTrue(af_state.verify(self.stage)["ok"])
                copy = sqlite3.connect(self.stage / "state.db")
                self.assertEqual(copy.execute("PRAGMA quick_check").fetchone()[0], "ok")
                copy.close()
        finally:
            stop.set()
            thread.join()
        count = sqlite3.connect(self.stage / "state.db").execute("SELECT count(*) FROM t").fetchone()[0]
        self.assertGreater(count, 0)
        live.close()

    def test_a_wal_only_commit_reaches_the_copy(self):
        db = self.home / "state.db"
        live = sqlite3.connect(db)
        live.execute("PRAGMA journal_mode=WAL")
        live.execute("PRAGMA wal_autocheckpoint=0")
        live.execute("CREATE TABLE t (n INTEGER)")
        live.execute("INSERT INTO t VALUES (42)")
        live.commit()
        self.assertTrue((self.home / "state.db-wal").stat().st_size > 0)
        af_state.stage(self.home, self.stage)
        copy = sqlite3.connect(self.stage / "state.db")
        self.assertEqual(copy.execute("SELECT n FROM t").fetchone()[0], 42)


class UserDataStays(Hydrated):
    def test_names_like_logs_or_cache_are_excluded_only_where_hermes_puts_them(self):
        keep = ["skills/x/cache/data.json", "skills/x/logs/notes.md", "memories/tmp/plan.md",
                "workspace/app/uv.lock", "workspace/app/venv/keep.txt", "workspace/app/sandboxes/a.txt"]
        for rel in keep:
            path = self.home / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("x")
        (self.home / "logs").mkdir()
        (self.home / "logs/gateway.log").write_text("x")
        af_state.stage(self.home, self.stage)
        names = {str(p.relative_to(self.stage)) for p in self.stage.rglob("*") if p.is_file()}
        self.assertEqual(names, {*keep, "config.yaml", af_state.MANIFEST})

    def test_each_profile_drops_the_same_rebuildable_files_as_the_home(self):
        keep = ["profiles/r/config.yaml", "profiles/r/sessions/a.json", "profiles/r/skills/x/cache/data.json",
                "profiles/r/workspace/app/logs/out.txt", "workspace/models_dev_cache.json",
                "profiles/notes.lock"]
        drop = ["profiles/r/cache/scratch/big.bin", "profiles/r/logs/agent.log", "profiles/r/tmp/x",
                "profiles/r/models_dev_cache.json", "profiles/r/models_dev_cache.etag", "profiles/r/gateway.pid",
                "profiles/r/auth.lock", "models_dev_cache.json", "models_dev_cache.etag", "cache/web/a.md"]
        for rel in keep + drop:
            path = self.home / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("x")
        af_state.stage(self.home, self.stage)
        names = {str(p.relative_to(self.stage)) for p in self.stage.rglob("*") if p.is_file()}
        self.assertEqual(names, {*keep, "config.yaml", af_state.MANIFEST})
        self.assertFalse((self.stage / "profiles/r/cache").exists())

    def test_a_broken_project_database_does_not_block_snapshots_or_restores(self):
        (self.home / "workspace").mkdir()
        (self.home / "workspace/trunc.sqlite").write_bytes(b"SQLite format 3\x00" + b"\x01" * 50)
        sqlite3.connect(self.home / "state.db").executescript("CREATE TABLE t (n); INSERT INTO t VALUES (1);")
        manifest = af_state.stage(self.home, self.stage)
        self.assertEqual(manifest["databases"], ["state.db"])
        self.assertTrue((self.stage / "workspace/trunc.sqlite").exists())
        self.assertTrue(af_state.verify(self.stage)["ok"])

    def test_a_corrupt_state_database_refuses_the_snapshot(self):
        (self.home / "state.db").write_bytes(b"SQLite format 3\x00" + b"\x01" * 5000)
        with self.assertRaises(RuntimeError):
            af_state.stage(self.home, self.stage)


class Verify(Hydrated):
    def test_no_manifest_is_untrusted(self):
        self.assertFalse(af_state.verify(self.home)["ok"])

    def test_a_snapshot_of_a_restored_home_verifies(self):
        (self.home / "a.md").write_text("hello")
        for _ in range(3):
            af_state.stage(self.home, self.stage)
            self.assertTrue(af_state.verify(self.stage)["ok"])
            shutil.rmtree(self.home)
            shutil.copytree(self.stage, self.home)

    def test_missing_or_truncated_files_are_untrusted(self):
        sqlite3.connect(self.home / "state.db").executescript("CREATE TABLE t (n); INSERT INTO t VALUES (1);")
        (self.home / "a.md").write_text("hello")
        (self.home / "b.md").write_text("hello")
        af_state.stage(self.home, self.stage)
        self.assertTrue(af_state.verify(self.stage)["ok"])
        (self.stage / "a.md").write_text("he")
        self.assertFalse(af_state.verify(self.stage)["ok"])
        (self.stage / "a.md").write_text("hello")
        (self.stage / "b.md").unlink()
        self.assertFalse(af_state.verify(self.stage)["ok"])

    def test_an_emptied_database_is_untrusted(self):
        sqlite3.connect(self.home / "state.db").executescript("CREATE TABLE t (n); INSERT INTO t VALUES (1);")
        manifest = af_state.stage(self.home, self.stage)
        (self.stage / "state.db").write_bytes(b"")
        self.assertFalse(af_state.verify(self.stage)["ok"], manifest)

    def test_missing_or_corrupt_database_is_untrusted(self):
        sqlite3.connect(self.home / "state.db").executescript("CREATE TABLE t (n); INSERT INTO t VALUES (1);")
        af_state.stage(self.home, self.stage)
        self.assertTrue(af_state.verify(self.stage)["ok"])
        raw = (self.stage / "state.db").read_bytes()
        (self.stage / "state.db").write_bytes(raw[:100] + b"\xff" * (len(raw) - 100))
        self.assertFalse(af_state.verify(self.stage)["ok"])
        (self.stage / "state.db").unlink()
        self.assertFalse(af_state.verify(self.stage)["ok"])


class SealRead(Base):
    def test_returns_secret_files_only(self):
        (self.home / ".env").write_text("K=v\n")
        (self.home / "config.yaml").write_text("a: 1\n")
        (self.home / "mcp-tokens").mkdir()
        (self.home / "mcp-tokens/x.json").write_text("{}")
        sealed = af_state.seal_read(self.home)["files"]
        self.assertEqual(set(sealed), {".env", "mcp-tokens/x.json"})
        self.assertEqual(base64.b64decode(sealed[".env"]), b"K=v\n")

    def test_every_hermes_store_is_sealed_and_kept_out_of_the_stage(self):
        stores = [".anthropic_oauth.json", "google_token.json", "slack_tokens.json", ".op.env",
                  "auth/google_oauth.json", "google_chat_user_tokens/a.json", "auth.json.bak", ".env.bak",
                  "browser-profiles/a/Cookies", "vault/vault.key", "home/.ssh/id_ed25519", "pairing/x.json",
                  "whatsapp/session/creds.json", "profiles/work/.env", "profiles/work/auth.json"]
        for rel in stores:
            path = self.home / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("TOKEN-VALUE")
        (self.home / "config.yaml").write_text("a: 1\n")
        af_state.stage(self.home, self.stage)
        staged = [p for p in self.stage.rglob("*") if p.is_file() and b"TOKEN-VALUE" in p.read_bytes()]
        self.assertEqual(staged, [])
        self.assertEqual(set(af_state.seal_read(self.home)["files"]), set(stores))

    def test_oversized_stores_drop_the_largest_and_say_so(self):
        (self.home / ".env").write_text("K=v\n")
        (self.home / "browser-profiles/a").mkdir(parents=True)
        (self.home / "browser-profiles/a/Cache").write_bytes(b"x" * (af_state.MAX_SEALED_BYTES + 1))
        result = af_state.seal_read(self.home)
        self.assertEqual(set(result["files"]), {".env"})
        self.assertEqual(result["dropped"], ["browser-profiles/a/Cache"])


class Apply(Base):
    def config(self):
        from ruamel.yaml import YAML
        return YAML().load((self.home / "config.yaml").read_text())

    def test_template_fills_first_launch_only(self):
        template = {"name": "t", "files": [{"path": "SOUL.md", "content": b64("v1")}]}
        report = self.bundle(template=template, config_defaults={"model": "m1", "display": {"theme": "x"}})
        self.assertEqual(report["template_files"], 1)
        self.assertEqual((self.home / "SOUL.md").read_text(), "v1")
        self.assertEqual(self.config()["model"], "m1")

        # The user edits things, and the template later changes. The user's edits stand.
        (self.home / "SOUL.md").write_text("mine")
        (self.home / "config.yaml").write_text("model: mine\n")
        template["files"][0]["content"] = b64("v2")
        report = self.bundle(template=template, config_defaults={"model": "m2"})
        self.assertEqual(report["template_files"], 0)
        self.assertEqual((self.home / "SOUL.md").read_text(), "mine")
        self.assertEqual(self.config()["model"], "mine")

    def test_a_template_assigned_later_still_fills_in(self):
        self.bundle(config_defaults={})
        (self.home / "config.yaml").write_text("model: mine\n")
        report = self.bundle(template={"name": "new", "files": [{"path": "SOUL.md", "content": b64("t")}]},
                             config_defaults={"model": "tmpl", "other": 1})
        self.assertEqual(report["template_files"], 1)
        self.assertEqual(self.config()["model"], "mine")
        self.assertEqual(self.config()["other"], 1)

    def test_a_managed_env_value_leaves_when_the_template_drops_it(self):
        self.bundle(env={"SHARED_TOKEN": "t", "KEEP": "k"})
        (self.home / ".env").write_text((self.home / ".env").read_text() + "MINE=m\n")
        self.bundle(env={"KEEP": "k"})
        lines = dict(l.split("=", 1) for l in (self.home / ".env").read_text().splitlines())
        self.assertEqual(lines, {"KEEP": "k", "MINE": "m"})

    def test_a_broken_config_is_set_aside_not_fatal(self):
        (self.home / "config.yaml").write_text("a: [unclosed\n  b: :\n")
        report = self.bundle(config_platform={"webapp": {"port": 9120}})
        self.assertTrue(report["config_recovered"])
        self.assertEqual(self.config()["webapp"]["port"], 9120)
        self.assertEqual(len(list(self.home.glob("config.yaml.corrupt.*"))), 1)

    def test_the_account_document_replaces_the_file_and_platform_keys_win(self):
        (self.home / "config.yaml").write_text("# old restored copy\nmodel: stale\nwebapp:\n  port: 1\n")
        self.bundle(config_yaml="# admin note\nmodel: chosen\nwebapp:\n  port: 1\n  extra: keep\n",
                    config_platform={"webapp": {"port": 9120, "enabled": True}})
        text = (self.home / "config.yaml").read_text()
        self.assertIn("# admin note", text)
        self.assertNotIn("stale", text)
        config = self.config()
        self.assertEqual(config["model"], "chosen")
        self.assertEqual(dict(config["webapp"]), {"port": 9120, "extra": "keep", "enabled": True})

    # Hermes reads config.yaml with ruamel's strict safe parser (hermes_yaml), not the round-trip one.
    def strict_load(self):
        from ruamel.yaml import YAML
        return YAML(typ="safe").load((self.home / "config.yaml").read_text())

    PROXIES = ["10.0.0.0/8", "127.0.0.1", "::1", "fc00::/7"]

    def test_a_json_document_comes_out_readable_by_hermes(self):
        doc = json.dumps({"model": {"default": "m1"}, "custom_providers": [{"name": "p", "base_url": "http://x/v1"}]})
        self.bundle(config_yaml=doc, config_platform={"webapp": {"port": 9120, "public_url": "https://a.example.com"},
                                                      "dashboard": {"trusted_proxies": self.PROXIES}})
        config = self.strict_load()
        self.assertEqual(config["dashboard"]["trusted_proxies"], self.PROXIES)
        self.assertEqual(config["model"]["default"], "m1")
        self.assertEqual(config["custom_providers"][0]["name"], "p")
        self.assertNotIn("{", (self.home / "config.yaml").read_text())

    def test_a_block_document_keeps_its_layout_and_comments(self):
        doc = "# my notes\nmodel:\n  default: m1  # the one I use\nterminal:\n  backend: local\n"
        self.bundle(config_yaml=doc, config_platform={"dashboard": {"trusted_proxies": self.PROXIES}})
        text = (self.home / "config.yaml").read_text()
        self.assertTrue(text.startswith(doc), text)
        self.assertEqual(self.strict_load()["dashboard"]["trusted_proxies"], self.PROXIES)

    def test_a_long_value_stays_on_its_keys_line(self):
        url = "https://gateway.ai.cloudflare.com/v1/0123456789abcdef0123456789abcdef/a-team-gateway/compat"
        doc = f"custom_providers:\n- name: gw\n  base_url: {url}\n"
        self.bundle(config_yaml=doc)
        self.assertIn(f"  base_url: {url}\n", (self.home / "config.yaml").read_text())

    def test_a_bound_dev_sandbox_is_on_from_the_first_boot(self):
        self.bundle(config_yaml="terminal:\n  cwd: /w\n", dev_sandbox=True)
        config = self.strict_load()
        self.assertEqual(config["plugins"]["enabled"], ["cloudflare-sandbox"])
        self.assertEqual(config["terminal"], {"cwd": "/w", "backend": "cloudflare_sandbox"})
        self.bundle(dev_sandbox=True)
        self.assertEqual(self.strict_load()["plugins"]["enabled"], ["cloudflare-sandbox"])

    def test_a_dev_sandbox_keeps_other_plugins_and_yields_to_the_users_choices(self):
        self.bundle(config_yaml="plugins:\n  enabled:\n  - mine\nterminal:\n  backend: docker\n", dev_sandbox=True)
        config = self.strict_load()
        self.assertEqual(config["plugins"]["enabled"], ["mine", "cloudflare-sandbox"])
        self.assertEqual(config["terminal"]["backend"], "docker")
        self.bundle(config_yaml="plugins:\n  disabled:\n  - cloudflare-sandbox\n", dev_sandbox=True)
        config = self.strict_load()
        self.assertEqual(config["plugins"]["enabled"], [])
        self.assertNotIn("backend", config.get("terminal") or {})

    def test_without_the_binding_the_dev_sandbox_is_taken_out_again(self):
        doc = "plugins:\n  enabled:\n  - mine\n  - cloudflare-sandbox\nterminal:\n  cwd: /w\n  backend: cloudflare_sandbox\n"
        self.bundle(config_yaml=doc)
        config = self.strict_load()
        self.assertEqual(config["plugins"]["enabled"], ["mine"])
        self.assertEqual(config["terminal"], {"cwd": "/w"})
        self.bundle(config_yaml="terminal:\n  backend: docker\n")
        self.assertEqual(self.strict_load()["terminal"]["backend"], "docker")

    def test_a_dev_sandbox_reaches_every_profile_and_leaves_the_rest_of_its_file_alone(self):
        doc = "# mine\nterminal:\n  cwd: /w\ncustom_providers:\n  - name: gw\n    base_url: https://example.com/a/very/long/path/that/goes/past/eighty/columns/of/text/v1\n"
        for name in ("researcher", "tester"):
            (self.home / "profiles" / name).mkdir(parents=True)
            (self.home / "profiles" / name / "config.yaml").write_text(doc)
        (self.home / "profiles" / "broken").mkdir()
        (self.home / "profiles" / "broken" / "config.yaml").write_text("a: [unclosed\n")
        report = self.bundle(dev_sandbox=True)
        self.assertEqual(report["profiles_dev_sandbox"], ["researcher", "tester"])
        text = (self.home / "profiles/researcher/config.yaml").read_text()
        self.assertEqual(text, doc.replace("  cwd: /w\n", "  cwd: /w\n  backend: cloudflare_sandbox\n") + "plugins:\n  enabled:\n    - cloudflare-sandbox\n")
        self.assertEqual((self.home / "profiles/broken/config.yaml").read_text(), "a: [unclosed\n")
        self.assertEqual(self.bundle(dev_sandbox=True)["profiles_dev_sandbox"], [])
        self.assertEqual(self.bundle()["profiles_dev_sandbox"], ["researcher", "tester"])
        self.assertEqual((self.home / "profiles/researcher/config.yaml").read_text(), doc + "plugins:\n  enabled: []\n")

    def test_a_document_that_is_not_a_mapping_fails_the_boot(self):
        with self.assertRaises(ValueError):
            self.bundle(config_yaml="- a\n- b\n")

    def test_a_provider_removed_from_the_document_is_gone_on_the_next_boot(self):
        self.bundle(config_yaml="custom_providers:\n- name: gw\n  base_url: b\n- name: mine\n  base_url: u\n")
        self.bundle(config_yaml="custom_providers:\n- name: mine\n  base_url: u\n")
        self.assertEqual([p["name"] for p in self.config()["custom_providers"]], ["mine"])

    def test_a_restored_file_is_replaced_by_the_document_each_boot(self):
        (self.home / "config.yaml").write_text("custom_providers:\n- name: left-over\n  base_url: old\n")
        self.bundle(config_yaml="model: m\n")
        self.assertNotIn("custom_providers", self.config())

    def test_env_defaults_yield_to_the_user_and_managed_env_does_not(self):
        (self.home / ".env").write_text("USER_KEY=mine\nMANAGED=old\n")
        self.bundle(env_defaults={"USER_KEY": "prefill", "NEW": "n"}, env={"MANAGED": "new"})
        lines = dict(l.split("=", 1) for l in (self.home / ".env").read_text().splitlines())
        self.assertEqual(lines, {"USER_KEY": "mine", "NEW": "n", "MANAGED": "new"})
        self.assertEqual((self.home / ".env").stat().st_mode & 0o777, 0o600)

    def test_sealed_files_return_private(self):
        self.bundle(sealed={".env": b64("K=v\n"), "mcp-tokens/x.json": b64("{}")})
        self.assertEqual((self.home / ".env").read_text(), "K=v\n")
        self.assertEqual((self.home / "mcp-tokens/x.json").stat().st_mode & 0o777, 0o600)

    def test_session_token_is_private(self):
        token = "a" * 43
        self.bundle(session_token=token)
        path = self.home / "webapp/session-token"
        self.assertEqual(path.read_text().strip(), token)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    GW = {"provider": "gw", "model": "m1", "key_env": "GW_KEY"}
    BYO = {"provider": "byo", "model": "m2", "key_env": "BYO_KEY"}

    def test_first_launch_selects_the_first_provider_with_a_credential(self):
        report = self.bundle(env={"GW_KEY": "t"}, provider_candidates=[self.GW, self.BYO])
        self.assertEqual(dict(self.config()["model"]), {"default": "m1", "provider": "gw"})
        self.assertEqual(report["inference"], {"selected": "gw", "missing": ["BYO_KEY"]})

    def test_a_missing_secret_falls_through_to_the_next_provider(self):
        report = self.bundle(env_defaults={"BYO_KEY": "mine"}, provider_candidates=[self.GW, self.BYO])
        self.assertEqual(dict(self.config()["model"]), {"default": "m2", "provider": "byo"})
        self.assertEqual(report["inference"], {"selected": "byo", "missing": ["GW_KEY"]})

    def test_no_credential_selects_nothing_and_says_so_by_name_only(self):
        report = self.bundle(provider_candidates=[self.GW])
        self.assertNotIn("model", self.config())
        self.assertEqual(report["inference"], {"selected": None, "missing": ["GW_KEY"]})

    def test_a_secret_added_later_selects_on_the_next_boot(self):
        self.bundle(provider_candidates=[self.GW])
        report = self.bundle(env={"GW_KEY": "t"}, provider_candidates=[self.GW])
        self.assertEqual(self.config()["model"]["provider"], "gw")
        self.assertEqual(report["inference"]["selected"], "gw")

    def test_a_user_key_in_env_counts(self):
        (self.home / ".env").write_text("BYO_KEY=mine\n")
        self.bundle(provider_candidates=[self.BYO])
        self.assertEqual(self.config()["model"]["provider"], "byo")

    def test_an_empty_value_is_not_a_credential(self):
        (self.home / ".env").write_text("GW_KEY=\n")
        self.bundle(provider_candidates=[self.GW])
        self.assertNotIn("model", self.config())

    def test_a_users_own_choice_is_never_replaced(self):
        self.bundle(env={"GW_KEY": "t"}, provider_candidates=[self.GW])
        (self.home / "config.yaml").write_text("model:\n  default: theirs\n  provider: other\n")
        report = self.bundle(env={"GW_KEY": "t"}, provider_candidates=[self.GW])
        self.assertEqual(dict(self.config()["model"]), {"default": "theirs", "provider": "other"})
        self.assertEqual(report["inference"]["selected"], "other")
        self.bundle(provider_candidates=[self.GW])
        self.assertEqual(self.config()["model"]["provider"], "other")

    def test_a_selection_whose_secret_is_withdrawn_moves_on(self):
        self.bundle(env={"GW_KEY": "t", "BYO_KEY": "b"}, provider_candidates=[self.GW, self.BYO])
        self.assertEqual(self.config()["model"]["provider"], "gw")
        self.bundle(env={"BYO_KEY": "b"}, provider_candidates=[self.GW, self.BYO])
        self.assertEqual(self.config()["model"]["provider"], "byo")
        self.bundle(provider_candidates=[self.GW, self.BYO])
        self.assertNotIn("model", self.config())

    def test_with_no_role_offering_a_provider_the_documents_model_is_left_alone(self):
        self.bundle(env={"GW_KEY": "t"}, provider_candidates=[self.GW])
        self.assertEqual(self.config()["model"]["provider"], "gw")
        # What a backup brings into a deployment that has no roles: our earlier selection, and no candidates.
        self.bundle()
        self.assertEqual(self.config()["model"]["provider"], "gw")

    def test_a_restored_layout_survives_a_boot_unchanged(self):
        doc = ("custom_providers:\n  - name: gw\n    base_url: https://example.com/v1\n    models:\n      m1:\n        context_length: 64000\n"
               "dashboard:\n  trusted_proxies:\n    - 127.0.0.1\n")
        (self.home / "config.yaml").write_text(doc)
        (self.home / ".agent-flare-template.json").write_text("{}")
        self.bundle(config_yaml=doc, config_platform={"dashboard": {"trusted_proxies": ["127.0.0.1"]}})
        self.assertEqual((self.home / "config.yaml").read_text(), doc)

    def test_a_role_change_moves_our_default_but_not_a_users_pick(self):
        self.bundle(env={"GW_KEY": "t"}, provider_candidates=[self.GW])
        moved = {**self.GW, "model": "m3"}
        self.bundle(env={"GW_KEY": "t"}, provider_candidates=[moved])
        self.assertEqual(self.config()["model"]["default"], "m3")
        config = (self.home / "config.yaml").read_text().replace("default: m3", "default: picked")
        (self.home / "config.yaml").write_text(config)
        self.bundle(env={"GW_KEY": "t"}, provider_candidates=[self.GW])
        self.assertEqual(self.config()["model"]["default"], "picked")

    def test_the_status_chip_is_installed_and_a_failure_is_harmless(self):
        source = Path(self.tmp.name) / "plugin.js"
        source.write_text("v2")
        target = self.home / "desktop-plugins/agent-flare/plugin.js"
        original = af_state.DESKTOP_PLUGIN
        try:
            af_state.DESKTOP_PLUGIN = source
            self.assertTrue(self.bundle()["desktop_plugin"])
            self.assertEqual(target.read_text(), "v2")
            af_state.DESKTOP_PLUGIN = Path(self.tmp.name) / "missing.js"
            self.assertFalse(self.bundle()["desktop_plugin"])
        finally:
            af_state.DESKTOP_PLUGIN = original

    def test_a_ui_default_fills_an_empty_store_and_never_replaces_a_choice(self):
        store = self.home / "ui-preferences.json"
        mode = "hermes-desktop-mode-v1"
        self.assertEqual(self.bundle(ui_defaults={mode: "dark"})["ui_defaults"], [mode])
        first = json.loads(store.read_text())
        self.assertEqual((first["version"], first["values"][mode]), (1, "dark"))
        self.assertTrue(first["generation"])
        store.write_text(json.dumps({"version": 1, "generation": "g", "revision": 7, "values": {mode: "light", "k": "v"}}))
        self.assertEqual(self.bundle(ui_defaults={mode: "dark"})["ui_defaults"], [])
        self.assertEqual(json.loads(store.read_text())["values"][mode], "light")
        store.write_text(json.dumps({"version": 1, "generation": "g", "revision": 7, "values": {"k": "v"}}))
        self.bundle(ui_defaults={mode: "dark"})
        kept = json.loads(store.read_text())
        self.assertEqual((kept["generation"], kept["revision"], kept["values"]), ("g", 8, {"k": "v", mode: "dark"}))
        store.write_text("not json")
        self.assertEqual(self.bundle(ui_defaults={mode: "dark"})["ui_defaults"], [])
        self.assertEqual(store.read_text(), "not json")

    def test_provider_credentials_stay_out_of_config_and_the_stage(self):
        self.bundle(env={"GW_KEY": "s3cret-value"}, provider_candidates=[self.GW],
                    config_yaml="custom_providers:\n- name: gw\n  base_url: b\n  key_env: GW_KEY\n")
        self.assertNotIn("s3cret-value", (self.home / "config.yaml").read_text())

    def test_paths_cannot_escape_home(self):
        with self.assertRaises(ValueError):
            self.bundle(sealed={"../outside": b64("x")})
        with self.assertRaises(ValueError):
            self.bundle(template={"name": "t", "files": [{"path": "/etc/x", "content": b64("x")}]})

    def test_create_and_list_profiles_normalizes_and_forces_sandbox(self):
        from ruamel.yaml import YAML
        yaml = YAML()
        self.bundle(env={"GW_KEY": "t", "OPENAI_BASE_URL": "https://ai.internal/v1", "OPENAI_API_KEY": "k"},
                    provider_candidates=[self.GW],
                    config_yaml="custom_providers:\n- name: gw\n  base_url: b\n  key_env: GW_KEY\n",
                    dev_sandbox=True)

        with self.assertRaises(ValueError):
            af_state.create_profile(self.home, "default")
        with self.assertRaises(ValueError):
            af_state.create_profile(self.home, "bad name!")

        # Pre-seed a profile with local backend and disabled cloudflare-sandbox plugin
        profile_dir = self.home / "profiles" / "client-api"
        profile_dir.mkdir(parents=True)
        (profile_dir / "config.yaml").write_text(
            "plugins:\n  disabled:\n    - cloudflare-sandbox\nterminal:\n  backend: local\n"
        )
        # Also create an empty directory without identity markers that must be ignored by list_profiles
        (self.home / "profiles" / "ghost-empty").mkdir(parents=True)

        created = af_state.create_profile(self.home, "Client-API", "/workspace/client-api")
        self.assertTrue(created["ok"])
        self.assertEqual(created["profile"], "client-api")
        self.assertEqual(created["cwd"], "/workspace/client-api")

        cfg = yaml.load((profile_dir / "config.yaml").read_text())
        self.assertIn("cloudflare-sandbox", cfg["plugins"]["enabled"])
        self.assertNotIn("cloudflare-sandbox", cfg["plugins"].get("disabled", []))
        self.assertEqual(cfg["terminal"]["backend"], "cloudflare_sandbox")
        self.assertEqual(cfg["terminal"]["cwd"], "/workspace/client-api")
        self.assertEqual(cfg["model"]["provider"], "gw")
        self.assertEqual(cfg["custom_providers"][0]["name"], "gw")

        env_text = (profile_dir / ".env").read_text()
        self.assertIn("CF_DEV_SANDBOX_URL=http://cfsandbox.internal", env_text)
        self.assertIn("OPENAI_BASE_URL=https://ai.internal/v1", env_text)

        # Fresh profile creates standard Hermes directories
        fresh = af_state.create_profile(self.home, "Fresh_One", "/workspace/fresh")
        self.assertTrue(fresh["ok"])
        self.assertEqual(fresh["profile"], "fresh_one")
        for subdir in af_state._PROFILE_DIRS:
            self.assertTrue((self.home / "profiles" / "fresh_one" / subdir).is_dir(), subdir)

        listed = af_state.list_profiles(self.home)
        self.assertEqual([p["name"] for p in listed["profiles"]], ["client-api", "fresh_one"])
        self.assertTrue(all(p["sandbox_enabled"] for p in listed["profiles"]))

    def test_kanban_defaults_seed_once_and_respect_user_opt_out(self):
        from ruamel.yaml import YAML
        yaml = YAML()
        initial_yaml = "platform_toolsets:\n  cli:\n  - file\n  - terminal\n"
        report = self.bundle(config_yaml=initial_yaml, dev_sandbox=True)
        self.assertTrue(report["kanban_seeded"])

        cfg = self.config()
        self.assertEqual(cfg["kanban"]["dispatch_in_gateway"], True)
        self.assertEqual(cfg["kanban"]["dispatch_interval_seconds"], 5)
        self.assertEqual(cfg["platform_toolsets"]["cli"], ["file", "terminal", "kanban"])

        marker = json.loads((self.home / af_state.TEMPLATE_MARKER).read_text())
        self.assertTrue(marker["kanban_seeded"])

        # Subsequent boot after user disables kanban and changes interval must preserve their choices.
        opted_out_yaml = (
            "platform_toolsets:\n  cli:\n  - file\n  - terminal\n"
            "kanban:\n  dispatch_in_gateway: false\n  dispatch_interval_seconds: 60\n"
        )
        self.bundle(config_yaml=opted_out_yaml, dev_sandbox=True)
        cfg2 = self.config()
        self.assertEqual(cfg2["kanban"]["dispatch_in_gateway"], False)
        self.assertEqual(cfg2["kanban"]["dispatch_interval_seconds"], 60)
        self.assertEqual(cfg2["platform_toolsets"]["cli"], ["file", "terminal"])

        # create_profile preserves existing platform_toolsets.cli and adds kanban.
        profile_dir = self.home / "profiles" / "kb-worker"
        profile_dir.mkdir(parents=True)
        (profile_dir / "config.yaml").write_text("platform_toolsets:\n  cli:\n  - file\n  - terminal\n")
        af_state.create_profile(self.home, "kb-worker", "/workspace/kb-worker")
        prof_cfg = yaml.load((profile_dir / "config.yaml").read_text())
        self.assertEqual(prof_cfg["platform_toolsets"]["cli"], ["file", "terminal", "kanban"])


if __name__ == "__main__":
    unittest.main()
