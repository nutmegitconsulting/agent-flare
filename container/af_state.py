#!/usr/bin/env python3
"""Container side of Agent Flare state handling. The Worker drives it through sandbox.exec.

  stage <home> <stage_dir>   Build a consistent copy of <home> to snapshot, minus excludes and secrets.
  seal-read <home>           Print the secret files as JSON (the Worker encrypts them into KV).
  verify <home>              Check a restored tree. Exit 1 when it can't be trusted.
  apply <home> <bundle>      Write sealed files, template files, managed config and env, from a JSON bundle.

Runs with af-python, the Hermes venv, which provides ruamel.yaml.
"""
from __future__ import annotations

import base64
import fnmatch
import json
import os
import re
import secrets
import shutil
import sqlite3
import stat
import sys
import time
from io import StringIO
from pathlib import Path

MANIFEST = ".agent-flare-manifest.json"
TEMPLATE_MARKER = ".agent-flare-template.json"
SQLITE_MAGIC = b"SQLite format 3\x00"

# Hermes' own definition of its credential stores decides what is secret. Secrets never enter a
# snapshot, because the bucket may be replicated. They're sealed into KV instead.
HERMES_SOURCE = "/opt/hermes-install/hermes-agent"
# Stores that are never sealed: rebuildable (webapp's credential is re-derived on every boot) or
# Hermes' own recovery copies of other stores.
NOT_SEALED_STORES = ("webapp", "backups", "state-snapshots")
# KV holds 25 MB per value, and sealing grows data by about 1.8x.
MAX_SEALED_BYTES = 12_000_000

# Rebuildable or process-bound, and only where Hermes itself puts them: at the top of the home and at
# the top of each profile, which is a home of its own. Names like "logs" or "cache" inside a skill or
# a project are the user's data.
EXCLUDED_TOP_LEVEL = {
    "logs", "cache", "image_cache", "audio_cache", "document_cache", "browser_screenshots", "sandboxes",
    "tmp", "hermes-agent", "source-checks", "telemetry", "runtime", "plugin-update-checks",
}
EXCLUDED_TOP_LEVEL_FILES = ("*.lock", ".startup-status", "gateway_state.json", "gateway.pid", "gateway.sock",
                            # The models.dev catalogue and its etag: megabytes per profile, refetched on start.
                            "models_dev_cache.*")
# Never meaningful, anywhere.
EXCLUDED_DIRS = {"__pycache__", "node_modules"}
EXCLUDED_FILES = ("*.db-wal", "*.db-shm", "*.db-journal", "*.pid", "*.sock", "*.pyc")
# Hermes keeps its dependency state and Python under the home root, but the install lives in the
# image, outside the snapshot. These links bridge the two; apply recreates them after a restore.
INSTALL_ROOT = Path("/opt/hermes-install")
INSTALL_LINKS = ("installs", "tools")
# Agents work here by default, because it's inside what gets snapshotted.
WORKSPACE = "workspace"
PRIVATE_MODE = 0o600
DESKTOP_PLUGIN = Path("/usr/local/lib/af-desktop-plugin.js")


def _credential_check():
    """Hermes' own test for "is this path a credential store". Importing it can't be optional: a
    guess here puts tokens in the bucket, so a failed import fails the snapshot."""
    if HERMES_SOURCE not in sys.path:
        sys.path.insert(0, HERMES_SOURCE)
    from hermes_cli.profiles import profile_path_is_private  # noqa: PLC0415
    return profile_path_is_private


def _home_parts(rel: str) -> tuple[str, ...]:
    """Path parts relative to the home that owns them. A profile is a home of its own, with the same
    stores, caches and logs."""
    parts = tuple(Path(rel).parts)
    if len(parts) >= 3 and parts[0] == "profiles":
        return parts[2:]
    return parts


def _is_secret(rel: str) -> bool:
    return _credential_check()(_home_parts(rel))


def _is_excluded_dir(rel: str, name: str) -> bool:
    if name in EXCLUDED_DIRS:
        return True
    if "/" not in rel and name in INSTALL_LINKS:
        return True
    return len(_home_parts(rel)) == 1 and name in EXCLUDED_TOP_LEVEL


def _is_critical_db(rel: str) -> bool:
    """Databases Hermes can't run without. Others are the user's project files: copied as well as
    possible, and never a reason to refuse a snapshot or distrust a restore."""
    parts = _home_parts(rel)
    return parts in (("state.db",), ("cron", "executions.db"))


def _is_excluded_file(rel: str, name: str) -> bool:
    if any(fnmatch.fnmatch(name, pattern) for pattern in EXCLUDED_FILES):
        return True
    return len(_home_parts(rel)) == 1 and any(fnmatch.fnmatch(name, pattern) for pattern in EXCLUDED_TOP_LEVEL_FILES)


def _is_sqlite(path: Path) -> bool:
    try:
        with path.open("rb") as handle:
            return handle.read(16) == SQLITE_MAGIC
    except OSError:
        return False


def _copy_sqlite(src: Path, dst: Path) -> None:
    """SQLite's backup API: a consistent copy including whatever is still in the WAL, safe while
    Hermes writes. A plain file copy of a live WAL database is how snapshots came back corrupt."""
    source = sqlite3.connect(f"file:{src}?mode=ro", uri=True, timeout=30)
    try:
        target = sqlite3.connect(dst)
        try:
            source.backup(target)
            target.execute("PRAGMA journal_mode=DELETE")
        finally:
            target.close()
    finally:
        source.close()


def stage(home: Path, stage_dir: Path) -> dict:
    _credential_check()
    # Hydration always writes config.yaml. Without it the home is gone or going, as in a container
    # that's shutting down, and an empty backup would outrank every good one.
    if not (home / "config.yaml").is_file():
        raise RuntimeError(f"refusing to snapshot {home}: no config.yaml")
    if stage_dir.exists():
        shutil.rmtree(stage_dir)
    stage_dir.mkdir(parents=True)
    os.chmod(stage_dir, 0o700)
    files = bytes_total = 0
    databases: list[str] = []
    skipped: list[str] = []
    for root, dirs, names in os.walk(home, followlinks=False):
        rel_root = os.path.relpath(root, home)
        rel_root = "" if rel_root == "." else rel_root
        kept = []
        for name in dirs:
            rel = os.path.join(rel_root, name)
            if _is_excluded_dir(rel, name) or _is_secret(rel):
                continue
            if os.path.islink(os.path.join(root, name)):
                os.symlink(os.readlink(os.path.join(root, name)), stage_dir / rel)
                files += 1
                continue
            kept.append(name)
            target = stage_dir / rel
            target.mkdir(exist_ok=True)
            shutil.copystat(os.path.join(root, name), target, follow_symlinks=False)
        dirs[:] = kept
        for name in names:
            rel = os.path.join(rel_root, name)
            src = Path(root) / name
            dst = stage_dir / rel
            # The manifest restored from the previous snapshot describes that one, not this one.
            if rel == MANIFEST or _is_secret(rel) or _is_excluded_file(rel, name):
                continue
            critical = _is_critical_db(rel)
            try:
                info = src.lstat()
                if stat.S_ISLNK(info.st_mode):
                    os.symlink(os.readlink(src), dst)
                elif not stat.S_ISREG(info.st_mode):
                    continue
                elif critical or _is_sqlite(src):
                    try:
                        _copy_sqlite(src, dst)
                    except sqlite3.Error:
                        if critical:
                            raise
                        dst.unlink(missing_ok=True)
                        shutil.copy2(src, dst)
                    if critical:
                        _check_database(dst, rel)
                        databases.append(rel)
                else:
                    shutil.copy2(src, dst)
                files += 1
                bytes_total += dst.lstat().st_size
            except (OSError, sqlite3.Error) as exc:
                # A critical database we can't capture must fail the snapshot, not produce a backup
                # that replaces a good one. Any other file can vanish mid-walk; note it and carry on.
                if critical:
                    raise RuntimeError(f"could not capture database {rel}: {exc}") from exc
                skipped.append(rel)
    manifest = {"created": int(time.time()), "files": files, "bytes": bytes_total,
                "databases": databases, "skipped": skipped}
    (stage_dir / MANIFEST).write_text(json.dumps(manifest), encoding="utf-8")
    return manifest


def _check_database(path: Path, rel: str) -> None:
    if path.stat().st_size == 0:
        raise RuntimeError(f"database is empty: {rel}")
    connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=30)
    try:
        result = connection.execute("PRAGMA quick_check").fetchone()
    finally:
        connection.close()
    if not result or result[0] != "ok":
        raise RuntimeError(f"database failed quick_check: {rel}")


def seal_read(home: Path) -> dict:
    """Secret files as base64, for the Worker to encrypt. Smallest first, so if there's more than
    fits, what's dropped is the bulky browser data rather than API keys. Dropped paths are reported."""
    _credential_check()
    candidates: list[tuple[int, str]] = []
    for root, dirs, names in os.walk(home, followlinks=False):
        rel_root = os.path.relpath(root, home)
        rel_root = "" if rel_root == "." else rel_root
        dirs[:] = [d for d in dirs if not _is_excluded_dir(os.path.join(rel_root, d), d)
                   and not (not rel_root and d in NOT_SEALED_STORES)]
        for name in names:
            rel = os.path.join(rel_root, name)
            path = Path(root) / name
            if _is_excluded_file(rel, name) or path.is_symlink() or not path.is_file() or not _is_secret(rel):
                continue
            candidates.append((path.stat().st_size, rel))
    files: dict[str, str] = {}
    dropped: list[str] = []
    total = 0
    for size, rel in sorted(candidates):
        if total + size > MAX_SEALED_BYTES:
            dropped.append(rel)
            continue
        total += size
        files[rel] = base64.b64encode((home / rel).read_bytes()).decode()
    return {"files": files, "dropped": dropped, "bytes": total}


def verify(home: Path) -> dict:
    """Trust a restored tree only if it holds everything its manifest promised."""
    problems: list[str] = []
    manifest_path = home / MANIFEST
    if not manifest_path.is_file():
        return {"ok": False, "problems": ["manifest missing"]}
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except ValueError as exc:
        return {"ok": False, "problems": [f"manifest unreadable: {exc}"]}

    files = bytes_total = 0
    for root, dirs, names in os.walk(home, followlinks=False):
        linked = [d for d in dirs if os.path.islink(os.path.join(root, d))]
        files += len(linked)
        dirs[:] = [d for d in dirs if d not in linked]
        for name in names:
            path = Path(root) / name
            if path == manifest_path:
                continue
            files += 1
            bytes_total += path.lstat().st_size
    if not (home / "config.yaml").is_file():
        problems.append("config.yaml missing")
    if files != manifest.get("files"):
        problems.append(f"expected {manifest.get('files')} files, found {files}")
    if bytes_total != manifest.get("bytes"):
        problems.append(f"expected {manifest.get('bytes')} bytes, found {bytes_total}")

    for rel in manifest.get("databases", []):
        path = home / rel
        if not path.is_file():
            problems.append(f"database missing: {rel}")
            continue
        try:
            _check_database(path, rel)
        except (RuntimeError, sqlite3.Error) as exc:
            problems.append(f"{rel}: {exc}")
    return {"ok": not problems, "problems": problems, "files": files, "bytes": bytes_total}


def _safe_path(home: Path, rel: str) -> Path:
    path = (home / rel).resolve()
    if path != home.resolve() and home.resolve() not in path.parents:
        raise ValueError(f"path escapes home: {rel!r}")
    return path


def _write(path: Path, data: bytes, mode: int | None = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".af-tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode if mode is not None else 0o644)
    with os.fdopen(fd, "wb") as handle:
        handle.write(data)
    if mode is not None:
        os.chmod(temporary, mode)
    os.replace(temporary, path)


def _deep_merge(base, overlay):
    """Overlay wins. Mappings merge key by key, in place, so ruamel keeps the file's comments. A
    list of named entries (custom_providers) merges by name, so a user's own entries survive."""
    for key, value in overlay.items():
        current = base.get(key)
        if isinstance(value, dict) and isinstance(current, dict):
            _deep_merge(current, value)
        elif (isinstance(value, list) and isinstance(current, list)
              and all(isinstance(e, dict) and "name" in e for e in [*value, *current])):
            names = {e["name"] for e in value}
            base[key] = [e for e in current if e["name"] not in names] + value
        else:
            base[key] = value
    return base


def _block_style(node):
    """Lay every mapping and list out in block style, in place. A document pasted as JSON or flow
    YAML loads as flow nodes, and ruamel writes merged values into them unquoted: "::1" in a flow
    list round-trips through ruamel but Hermes' safe parser rejects the file, and the webapp never
    starts. Block style keeps keys, order, values and comments; only the layout changes."""
    if hasattr(node, "fa"):
        node.fa.set_block_style()
    if isinstance(node, dict):
        for value in node.values():
            _block_style(value)
    elif isinstance(node, list):
        for value in node:
            _block_style(value)
    return node


DEV_SANDBOX_PLUGIN = "cloudflare-sandbox"
DEV_SANDBOX_BACKEND = "cloudflare_sandbox"
DEFAULT_KANBAN_CONFIG = {"dispatch_in_gateway": True, "dispatch_interval_seconds": 5}


def _enable_kanban_toolset_via_hermes(target_home: Path) -> bool:
    """Enable the ``kanban`` toolset on ``cli`` through Hermes' own API so all default toolsets are preserved."""
    if not Path(HERMES_SOURCE).is_dir():
        return False
    old_hermes_home = os.environ.get("HERMES_HOME")
    try:
        if HERMES_SOURCE not in sys.path:
            sys.path.insert(0, HERMES_SOURCE)
        os.environ["HERMES_HOME"] = str(target_home)
        from hermes_cli.config import load_config  # noqa: PLC0415
        from hermes_cli.tools_config import _save_platform_tools  # noqa: PLC0415
        from tools.toolsets import _get_platform_tools  # noqa: PLC0415
        cfg = load_config()
        enabled = set(_get_platform_tools(cfg, "cli", include_default_mcp_servers=False))
        enabled.add("kanban")
        _save_platform_tools(cfg, "cli", enabled)
        return True
    except Exception:
        return False
    finally:
        if old_hermes_home is None:
            os.environ.pop("HERMES_HOME", None)
        else:
            os.environ["HERMES_HOME"] = old_hermes_home


def _dev_sandbox(config: dict, bound: bool, *, force: bool = False) -> None:
    """With a dev sandbox bound to this deployment, the plugin is on and the terminal runs there from the
    first boot, with nothing for the user to enable. Both yield to a choice in the document unless
    ``force=True`` (explicit Sandbox Profiles provisioning): a plugin listed under plugins.disabled stays
    off, and a terminal.backend that names something stays. Without the binding the backend can't work,
    so both are taken out again and the terminal is Hermes' default."""
    plugins = config.get("plugins")
    terminal = config.get("terminal")
    if bound:
        if not isinstance(plugins, dict):
            plugins = config["plugins"] = {}
        enabled = plugins.get("enabled")
        if not isinstance(enabled, list):
            enabled = plugins["enabled"] = []
        off = plugins.get("disabled")
        if force and isinstance(off, list) and DEV_SANDBOX_PLUGIN in off:
            off.remove(DEV_SANDBOX_PLUGIN)
        if DEV_SANDBOX_PLUGIN not in enabled and (force or DEV_SANDBOX_PLUGIN not in (off if isinstance(off, list) else [])):
            enabled.append(DEV_SANDBOX_PLUGIN)
        if not isinstance(terminal, dict):
            terminal = config["terminal"] = {}
        if force:
            if DEV_SANDBOX_PLUGIN in enabled:
                terminal["backend"] = DEV_SANDBOX_BACKEND
        elif not terminal.get("backend") and DEV_SANDBOX_PLUGIN in enabled:
            terminal["backend"] = DEV_SANDBOX_BACKEND
        return
    if isinstance(plugins, dict) and isinstance(plugins.get("enabled"), list) and DEV_SANDBOX_PLUGIN in plugins["enabled"]:
        plugins["enabled"].remove(DEV_SANDBOX_PLUGIN)
    if isinstance(terminal, dict) and terminal.get("backend") == DEV_SANDBOX_BACKEND:
        del terminal["backend"]


def _profiles_dev_sandbox(home: Path, bound: bool, yaml, cf_dev_sandbox_url: str | None = None) -> list[str]:
    """Each Hermes profile has its own config.yaml, and its terminal follows that file, not the account's.
    The same dev-sandbox rule is applied to each. A profile's file is otherwise the user's: it's written
    only when the rule changes it, and one that won't load is left alone. When bound and a
    CF_DEV_SANDBOX_URL is available, also propagate it into each profile's .env. Returns the profiles changed."""
    from ruamel.yaml import YAMLError
    changed = []
    for path in sorted((home / "profiles").glob("*/config.yaml")):
        profile_changed = False
        try:
            before = path.read_text(encoding="utf-8")
            config = yaml.load(before)
        except (OSError, YAMLError, UnicodeDecodeError):
            continue
        if not isinstance(config, dict):
            continue
        _dev_sandbox(config, bound)
        buffer = StringIO()
        yaml.dump(config, buffer)
        if buffer.getvalue() != before:
            _write(path, buffer.getvalue().encode())
            profile_changed = True
        if bound and cf_dev_sandbox_url:
            prof_env = path.parent / ".env"
            if _env_values(prof_env).get("CF_DEV_SANDBOX_URL") != cf_dev_sandbox_url:
                _update_env(prof_env, {"CF_DEV_SANDBOX_URL": cf_dev_sandbox_url})
                profile_changed = True
        if profile_changed:
            changed.append(path.parent.name)
    return changed


_PROFILE_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_PROFILE_IDENTITY_MARKERS = ("config.yaml", ".env", "SOUL.md", "profile.yaml", "auth.json", "state.db")
_PROFILE_DIRS = ("memories", "sessions", "skills", "skins", "logs", "plans", "workspace", "cron", "home")


def _profile_has_identity(profile_dir: Path) -> bool:
    return any((profile_dir / marker).is_file() or (profile_dir / marker).is_symlink()
               for marker in _PROFILE_IDENTITY_MARKERS)


def _profile_is_deleted(profile_dir: Path) -> bool:
    if Path(HERMES_SOURCE).is_dir():
        try:
            if HERMES_SOURCE not in sys.path:
                sys.path.insert(0, HERMES_SOURCE)
            from hermes_constants import named_profile_is_deleted  # noqa: PLC0415
            return bool(named_profile_is_deleted(profile_dir))
        except Exception:
            pass
    return (profile_dir / ".deleted").exists()


def _clear_profile_deleted(profile_dir: Path) -> None:
    if Path(HERMES_SOURCE).is_dir():
        try:
            if HERMES_SOURCE not in sys.path:
                sys.path.insert(0, HERMES_SOURCE)
            from hermes_constants import clear_named_profile_deleted  # noqa: PLC0415
            clear_named_profile_deleted(profile_dir)
        except Exception:
            pass
    tombstone = profile_dir / ".deleted"
    if tombstone.exists() or tombstone.is_symlink():
        try:
            tombstone.unlink()
        except OSError:
            pass


def list_profiles(home: Path) -> dict:
    """List existing Hermes profiles and whether each is wired to the shared DevSandbox."""
    from ruamel.yaml import YAML, YAMLError

    yaml = YAML()
    profiles_dir = home / "profiles"
    items: list[dict] = []
    if profiles_dir.is_dir():
        for entry in sorted(profiles_dir.iterdir()):
            if (not entry.is_dir() or entry.name == "default" or not _PROFILE_NAME_RE.match(entry.name)
                    or _profile_is_deleted(entry) or not _profile_has_identity(entry)):
                continue
            config_path = entry / "config.yaml"
            config: dict = {}
            if config_path.is_file():
                try:
                    loaded = yaml.load(config_path.read_text(encoding="utf-8"))
                    if isinstance(loaded, dict):
                        config = loaded
                except (OSError, YAMLError, UnicodeDecodeError):
                    pass
            plugins = config.get("plugins") if isinstance(config.get("plugins"), dict) else {}
            enabled = plugins.get("enabled") if isinstance(plugins.get("enabled"), list) else []
            terminal = config.get("terminal") if isinstance(config.get("terminal"), dict) else {}
            backend = terminal.get("backend") if isinstance(terminal.get("backend"), str) else None
            cwd = terminal.get("cwd") if isinstance(terminal.get("cwd"), str) else None
            items.append({
                "name": entry.name,
                "sandbox_enabled": DEV_SANDBOX_PLUGIN in enabled and backend == DEV_SANDBOX_BACKEND,
                "backend": backend,
                "cwd": cwd,
            })
    return {"ok": True, "profiles": items}


def create_profile(home: Path, name: str, cwd: str | None = None) -> dict:
    """Create or update ~/.hermes/profiles/<name>/ pre-wired for the user's shared DevSandbox."""
    name = name.strip().lower()
    if name == "default" or not _PROFILE_NAME_RE.match(name):
        raise ValueError("profile name must be 1-64 lowercase alphanumeric, dash, or underscore characters (and not 'default')")
    if cwd is not None:
        norm = os.path.normpath(cwd)
        if norm != "/workspace" and not norm.startswith("/workspace/"):
            raise ValueError("cwd must be /workspace or a subdirectory of /workspace")
        cwd = norm

    from ruamel.yaml import YAML, YAMLError
    yaml = YAML()
    yaml.preserve_quotes = True

    profile_dir = home / "profiles" / name
    if not profile_dir.is_dir() or not _profile_has_identity(profile_dir) or _profile_is_deleted(profile_dir):
        _clear_profile_deleted(profile_dir)
        bootstrapped = False
        if Path(HERMES_SOURCE).is_dir():
            old_hermes_home = os.environ.get("HERMES_HOME")
            try:
                if HERMES_SOURCE not in sys.path:
                    sys.path.insert(0, HERMES_SOURCE)
                os.environ["HERMES_HOME"] = str(home)
                from hermes_cli.profiles import create_profile as hermes_create_profile  # noqa: PLC0415
                hermes_create_profile(name, seed_model=True)
                bootstrapped = True
            except FileExistsError:
                bootstrapped = True
            except Exception:
                bootstrapped = False
            finally:
                if old_hermes_home is None:
                    os.environ.pop("HERMES_HOME", None)
                else:
                    os.environ["HERMES_HOME"] = old_hermes_home
        if not bootstrapped:
            profile_dir.mkdir(parents=True, exist_ok=True)
            for subdir in _PROFILE_DIRS:
                (profile_dir / subdir).mkdir(parents=True, exist_ok=True)
    config_path = profile_dir / "config.yaml"
    config = {}
    if config_path.exists():
        loaded = yaml.load(config_path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            config = loaded

    # Inherit model & custom_providers from root config.yaml as defaults so new profiles work immediately.
    root_config_path = home / "config.yaml"
    if root_config_path.is_file():
        try:
            root_cfg = yaml.load(root_config_path.read_text(encoding="utf-8"))
            if isinstance(root_cfg, dict):
                inherited = {k: root_cfg[k] for k in ("model", "custom_providers") if k in root_cfg}
                if inherited:
                    _fill_defaults(config, inherited)
        except (OSError, YAMLError, UnicodeDecodeError):
            pass

    _dev_sandbox(config, True, force=True)
    if cwd is not None:
        terminal = config.get("terminal")
        if not isinstance(terminal, dict):
            terminal = {}
            config["terminal"] = terminal
        terminal["cwd"] = cwd

    prof_toolsets = config.get("platform_toolsets")
    prof_kanban_inline = isinstance(prof_toolsets, dict) and isinstance(prof_toolsets.get("cli"), list)
    if prof_kanban_inline and "kanban" not in prof_toolsets["cli"]:
        prof_toolsets["cli"].append("kanban")

    buffer = StringIO()
    yaml.default_flow_style = False
    yaml.dump(_block_style(config), buffer)
    _write(config_path, buffer.getvalue().encode())
    if not prof_kanban_inline:
        _enable_kanban_toolset_via_hermes(profile_dir)

    root_env = _env_values(home / ".env")
    prof_env = _env_values(profile_dir / ".env")
    env_updates: dict[str, str] = {
        "CF_DEV_SANDBOX_URL": root_env.get("CF_DEV_SANDBOX_URL") or "http://cfsandbox.internal",
    }
    for key in ("OPENAI_BASE_URL", "OPENAI_API_KEY"):
        if key in root_env and key not in prof_env:
            env_updates[key] = root_env[key]
    _update_env(profile_dir / ".env", env_updates)

    if Path(HERMES_SOURCE).is_dir():
        try:
            if HERMES_SOURCE not in sys.path:
                sys.path.insert(0, HERMES_SOURCE)
            from hermes_cli.gateway_multiplex_served import notify_multiplexer_profiles_changed  # noqa: PLC0415
            notify_multiplexer_profiles_changed(name)
        except Exception:
            pass
    return {"ok": True, "profile": name, "path": str(profile_dir), "cwd": cwd}


def _fill_defaults(base, defaults):
    """Base wins: add only what's absent, so a user's later edits to a default survive."""
    for key, value in defaults.items():
        if key not in base:
            base[key] = value
        elif isinstance(value, dict) and isinstance(base[key], dict):
            _fill_defaults(base[key], value)
    return base


def _update_env(path: Path, updates: dict[str, str]) -> None:
    lines = path.read_text(encoding="utf-8").splitlines() if path.exists() else []
    lines = [line for line in lines if line.split("=", 1)[0].strip() not in updates]
    lines.extend(f"{key}={value}" for key, value in updates.items())
    _write(path, ("\n".join(lines) + "\n").encode(), PRIVATE_MODE)


def _env_values(path: Path) -> dict[str, str]:
    if not path.exists():
        return {}
    pairs = (line.split("=", 1) for line in path.read_text(encoding="utf-8").splitlines() if "=" in line)
    return {key.strip(): value.strip() for key, value in pairs if not key.lstrip().startswith("#")}


def _select_provider(config: dict, candidates: list[dict], env: dict[str, str], ours: str | None,
                     our_model: str | None = None) -> str | None:
    """Make the template's first provider with a credential the selected one. Hermes needs this: a
    provider that's only listed leaves it reporting that nothing is connected. Runs on every boot, so a
    secret added later takes effect, but it never overrides a choice the user made. A selection this
    code made is replaced once its credential has gone, or when the role's default changes.
    Returns what this code has selected, if anything."""
    # With no role offering a provider there is nothing to select or withdraw: the document's model stays
    # as it is. This is what keeps the model a restored backup brings into a deployment with no roles.
    if not candidates:
        return None
    usable = [c for c in candidates if env.get(c["key_env"])]
    model = config.get("model")
    current = model.get("provider") if isinstance(model, dict) else None
    # Anything that names a model is a choice; only an empty slot is ours to fill.
    empty = not model or (isinstance(model, dict) and not model.get("default") and not model.get("model"))
    stale = bool(ours) and current == ours and not any(c["provider"] == ours for c in usable)
    if not empty and not stale:
        if current != ours or not ours:
            return None
        if our_model and model.get("default") != our_model:
            return None  # Same provider, but the user picked another model.
        if usable and our_model and usable[0]["provider"] == ours and usable[0]["model"] != our_model:
            model["default"] = usable[0]["model"]
        return ours
    if usable:
        config["model"] = {"default": usable[0]["model"], "provider": usable[0]["provider"]}
        return usable[0]["provider"]
    config.pop("model", None)
    return None


def _install_desktop_plugin(home: Path) -> bool:
    """Our status chip, in Hermes's own plugin folder. Nothing depends on it, so a failure here is only no chip."""
    try:
        _write(home / "desktop-plugins" / "agent-flare" / "plugin.js", DESKTOP_PLUGIN.read_bytes())
        return True
    except OSError:
        return False


def _seed_ui_preferences(home: Path, defaults: dict[str, str]) -> list[str]:
    """Add webapp preferences the store lacks, in the document Hermes's own ui_preferences module writes.
    Never changes one that's there: that's the user's. An unreadable store is Hermes's to deal with."""
    path = home / "ui-preferences.json"
    document: dict = {}
    if path.exists():
        try:
            document = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
        if not isinstance(document, dict):
            return []
    values = document.get("values") if isinstance(document.get("values"), dict) else {}
    added = [key for key in defaults if key not in values]
    if not added:
        return []
    revision = document.get("revision") if isinstance(document.get("revision"), int) else 0
    _write(path, json.dumps({
        "version": 1, "generation": document.get("generation") or secrets.token_hex(8), "revision": revision + 1,
        "values": {**values, **{key: defaults[key] for key in added}},
    }).encode())
    return added


def apply(home: Path, bundle_path: Path) -> dict:
    from ruamel.yaml import YAML
    from ruamel.yaml.error import YAMLError

    bundle = json.loads(bundle_path.read_text(encoding="utf-8"))
    home.mkdir(parents=True, exist_ok=True)
    report = {"sealed": 0, "template_files": 0, "template": None, "config_recovered": False}
    if INSTALL_ROOT.is_dir():
        for name in INSTALL_LINKS:
            link = home / name
            if not link.is_symlink():
                if link.exists():
                    shutil.rmtree(link)
                link.symlink_to(INSTALL_ROOT / name)
    (home / WORKSPACE).mkdir(exist_ok=True)

    for rel, content in bundle.get("sealed", {}).items():
        _write(_safe_path(home, rel), base64.b64decode(content), PRIVATE_MODE)
        report["sealed"] += 1

    marker_path = home / TEMPLATE_MARKER
    try:
        marker = json.loads(marker_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        marker = {}
    first_launch = not marker
    template = bundle.get("template") or {}
    # A template's defaults and files apply the first time a user gets that template, which may be
    # long after their first launch: assigning someone a template later still fills them in.
    new_template = bool(template) and marker.get("name") != template.get("name")
    if new_template:
        for entry in template.get("files", []):
            path = _safe_path(home, entry["path"])
            if not path.exists():
                _write(path, base64.b64decode(entry["content"]), entry.get("mode"))
                report["template_files"] += 1
    report["template"] = template.get("name")

    yaml = YAML()
    yaml.preserve_quotes = True
    # ruamel folds a value past 80 columns onto the next line. A gateway base_url is longer than that,
    # and the file is edited by hand, so every value stays on its key's line.
    yaml.width = 4096
    # Hermes writes list items indented under their key. Writing them the same way means a boot doesn't
    # re-lay-out the file a backup restored or a user edited.
    yaml.indent(mapping=2, sequence=4, offset=2)
    config_path = home / "config.yaml"
    # The account's own document, kept in R2. The Worker checks it before saving, so a parse failure
    # here means something outside the Worker wrote it, and the boot fails loudly rather than guess.
    config_text = bundle.get("config_yaml")
    config = None
    if config_text is not None:
        config = yaml.load(config_text)
        if not isinstance(config, dict):
            raise ValueError("config.yaml from R2 is not a mapping")
    elif config_path.exists():
        try:
            config = yaml.load(config_path.read_text(encoding="utf-8"))
        except (YAMLError, UnicodeDecodeError):
            # A user's broken config must not stop their agent booting. It's kept, not lost.
            os.replace(config_path, home / f"config.yaml.corrupt.{int(time.time())}")
            report["config_recovered"] = True
            first_launch = True
    config = config if isinstance(config, dict) else {}
    if first_launch:
        _fill_defaults(config, bundle.get("platform_defaults") or {})
    if first_launch or new_template:
        _fill_defaults(config, bundle.get("config_defaults") or {})
    # Platform keys win every boot, so a document can't move the port or the public URL.
    _deep_merge(config, bundle.get("config_platform") or {})
    _dev_sandbox(config, bool(bundle.get("dev_sandbox")))

    kanban_seeded = bool(marker.get("kanban_seeded"))
    seed_kanban_after_write = False
    if not kanban_seeded:
        _fill_defaults(config, {"kanban": dict(DEFAULT_KANBAN_CONFIG)})
        platform_toolsets = config.get("platform_toolsets")
        if isinstance(platform_toolsets, dict) and isinstance(platform_toolsets.get("cli"), list):
            if "kanban" not in platform_toolsets["cli"]:
                platform_toolsets["cli"].append("kanban")
            kanban_seeded = True
        else:
            seed_kanban_after_write = True

    env_path = home / ".env"
    lines = env_path.read_text(encoding="utf-8").splitlines() if env_path.exists() else []
    existing = {line.split("=", 1)[0].strip() for line in lines}
    managed = bundle.get("env") or {}
    # Values the last template managed and this one doesn't must leave, or a removed shared token
    # would stay in .env and be resealed on every snapshot.
    removed = set(marker.get("managed_env", [])) - set(managed)
    if removed:
        lines = [line for line in lines if line.split("=", 1)[0].strip() not in removed]
        _write(env_path, ("\n".join(lines) + "\n").encode(), PRIVATE_MODE)
    env = {k: v for k, v in (bundle.get("env_defaults") or {}).items() if k not in existing}
    env.update(managed)
    if env:
        _update_env(env_path, env)

    candidates = bundle.get("provider_candidates") or []
    env_values = _env_values(env_path)
    selected = _select_provider(config, candidates, env_values, marker.get("selected_provider"),
                                marker.get("selected_model"))
    model = config.get("model")
    report["inference"] = {  # Names only: this goes to the logs.
        "selected": model.get("provider") if isinstance(model, dict) else ("auto" if model else None),
        "missing": sorted({c["key_env"] for c in candidates if not env_values.get(c["key_env"])}),
    }

    buffer = StringIO()
    yaml.default_flow_style = False
    yaml.dump(_block_style(config), buffer)
    _write(config_path, buffer.getvalue().encode())
    if seed_kanban_after_write and _enable_kanban_toolset_via_hermes(home):
        kanban_seeded = True
    report["kanban_seeded"] = kanban_seeded
    cf_dev_sandbox_url = env_values.get("CF_DEV_SANDBOX_URL") or (bundle.get("platform_env") or {}).get("CF_DEV_SANDBOX_URL")
    report["profiles_dev_sandbox"] = _profiles_dev_sandbox(
        home, bool(bundle.get("dev_sandbox")), yaml, cf_dev_sandbox_url
    )

    _write(marker_path, json.dumps({
        "name": template.get("name"), "applied": int(time.time()), "managed_env": sorted(managed),
        "selected_provider": selected,
        "selected_model": model.get("default") if selected and isinstance(model, dict) else None,
        "kanban_seeded": kanban_seeded,
    }).encode())

    session_token = bundle.get("session_token")
    if session_token:
        _write(home / "webapp" / "session-token", (session_token + "\n").encode(), PRIVATE_MODE)
        os.chmod(home / "webapp", 0o700)

    report["ui_defaults"] = _seed_ui_preferences(home, bundle.get("ui_defaults") or {})
    report["desktop_plugin"] = _install_desktop_plugin(home)

    for rel in (".env", "auth.json"):
        path = home / rel
        if path.exists():
            os.chmod(path, PRIVATE_MODE)
    return report


def main(argv: list[str]) -> int:
    command = argv[1] if len(argv) > 1 else ""
    if command == "stage" and len(argv) == 4:
        print(json.dumps(stage(Path(argv[2]), Path(argv[3]))))
        return 0
    if command == "seal-read" and len(argv) == 3:
        print(json.dumps(seal_read(Path(argv[2]))))
        return 0
    if command == "verify" and len(argv) == 3:
        result = verify(Path(argv[2]))
        print(json.dumps(result))
        return 0 if result["ok"] else 1
    if command == "apply" and len(argv) == 4:
        print(json.dumps(apply(Path(argv[2]), Path(argv[3]))))
        return 0
    if command == "list-profiles" and len(argv) == 3:
        print(json.dumps(list_profiles(Path(argv[2]))))
        return 0
    if command == "create-profile" and len(argv) >= 4:
        home_arg = Path(argv[2])
        name_arg = argv[3]
        cwd_arg = None
        rest = argv[4:]
        i = 0
        while i < len(rest):
            if rest[i] == "--cwd" and i + 1 < len(rest):
                cwd_arg = rest[i + 1]
                i += 2
            elif rest[i].startswith("--cwd="):
                cwd_arg = rest[i].split("=", 1)[1]
                i += 1
            else:
                print(json.dumps({"ok": False, "error": f"unknown argument: {rest[i]}"}), file=sys.stderr)
                return 2
        try:
            print(json.dumps(create_profile(home_arg, name_arg, cwd_arg)))
            return 0
        except ValueError as exc:
            print(json.dumps({"ok": False, "error": str(exc)}))
            return 1
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
