#!/usr/bin/env python3
"""Adds or updates one PostgreSQL connection in SQLTools (the VS Code extension).

    PM_SQLTOOLS_PASSWORD=... pm-sqltools-upsert-connection.py --name "app-dev (local)" \
        --port 5433 --database app-dev --user postgres [--server localhost] [--group "Local Docker"]

The connection is matched by name, so running it again updates it in place and leaves every
other connection alone. The password comes from PM_SQLTOOLS_PASSWORD (never the command line);
when it is empty SQLTools asks for it on connect. Nothing secret is printed.

The settings file is PM_SQLTOOLS_SETTINGS_FILE when set; otherwise VS Code's user settings: on
WSL the single Windows profile under /mnt/c/Users/*/AppData/Roaming/Code/User, else
~/.config/Code/User. A file that isn't plain JSON (comments, trailing commas) is left untouched.
"""
import argparse
import glob
import json
import os
import pathlib
import sys
import tempfile


def settings_file() -> pathlib.Path | None:
    explicit = os.environ.get("PM_SQLTOOLS_SETTINGS_FILE", "").strip()
    if explicit:
        return pathlib.Path(explicit)
    windows = glob.glob("/mnt/c/Users/*/AppData/Roaming/Code/User/settings.json")
    if len(windows) == 1:
        return pathlib.Path(windows[0])
    if len(windows) > 1:
        print("pm-sqltools: several Windows VS Code profiles; set PM_SQLTOOLS_SETTINGS_FILE", file=sys.stderr)
        return None
    linux = pathlib.Path.home() / ".config/Code/User/settings.json"
    return linux if linux.parent.is_dir() else None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--name", required=True)
    parser.add_argument("--port", required=True, type=int)
    parser.add_argument("--database", required=True)
    parser.add_argument("--user", required=True)
    parser.add_argument("--server", default="localhost")
    parser.add_argument("--group", default="Local Docker")
    args = parser.parse_args()

    target = settings_file()
    if target is None:
        print("pm-sqltools: no VS Code settings file found; skipping", file=sys.stderr)
        return 0

    try:
        settings = json.loads(target.read_text(encoding="utf-8")) if target.exists() else {}
    except json.JSONDecodeError:
        print(f"pm-sqltools: {target} is not plain JSON; add the connection by hand", file=sys.stderr)
        return 1
    if not isinstance(settings, dict):
        print(f"pm-sqltools: {target} does not hold a settings object", file=sys.stderr)
        return 1

    connection = {
        "name": args.name,
        "group": args.group,
        "driver": "PostgreSQL",
        "server": args.server,
        "port": args.port,
        "database": args.database,
        "username": args.user,
        "previewLimit": 50,
        "connectionTimeout": 15,
    }
    password = os.environ.get("PM_SQLTOOLS_PASSWORD", "")
    if password:
        connection["password"] = password
    else:
        connection["askForPassword"] = True

    connections = settings.get("sqltools.connections")
    if not isinstance(connections, list):
        connections = []
    kept = [c for c in connections if not (isinstance(c, dict) and c.get("name") == args.name)]
    existing = next((c for c in connections if isinstance(c, dict) and c.get("name") == args.name), None)
    if existing == connection:
        print(f"pm-sqltools: '{args.name}' is already current ({args.server}:{args.port})", file=sys.stderr)
        return 0
    settings["sqltools.connections"] = kept + [connection]

    # Written beside the original and swapped in, so a failure never leaves half a file.
    target.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(dir=target.parent, prefix=".settings-", suffix=".json")
    try:
        with os.fdopen(handle, "w", encoding="utf-8", newline="\n") as out:
            json.dump(settings, out, indent=4, ensure_ascii=False)
            out.write("\n")
        os.replace(temporary, target)
    except BaseException:
        pathlib.Path(temporary).unlink(missing_ok=True)
        raise
    action = "updated" if existing else "added"
    print(f"pm-sqltools: {action} '{args.name}' -> {args.server}:{args.port}/{args.database}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
