#!/usr/bin/env python3
"""Run a command with SOPS-encrypted files supplied through memory only.

Usage:
    pm-encrypted-arg-handoff.py -- <command> [args...]

Any argument containing the token ``pm-encrypted:<path>`` has that token
replaced by a ``/proc/<pid>/fd/<n>`` path holding the decrypted content, so
``@pm-encrypted:params.json`` becomes ``@/proc/<pid>/fd/<n>`` (Azure CLI) and
``pm-encrypted:env.json`` becomes ``/proc/<pid>/fd/<n>`` (gcloud and others).
Plaintext never touches disk. Decrypted JSON is re-serialized so callers
receive canonical JSON without SOPS metadata.
"""
import json
import os
import subprocess
import sys

TOKEN = "pm-encrypted:"


def decrypt(path):
    share = os.environ.get(
        "PORTMASON_SHARE", os.path.dirname(os.path.realpath(__file__))
    )
    result = subprocess.run(
        [sys.executable, os.path.join(share, "pm-secret.py"),
         "sops", "decrypt", "--stdout", "--", path],
        capture_output=True, text=True, timeout=60,
    )
    if result.returncode:
        raise RuntimeError("decryption failed")
    content = result.stdout
    try:
        content = json.dumps(json.loads(content), indent=2) + "\n"
    except ValueError:
        pass
    return content


def main():
    args = sys.argv[1:]
    if args[:1] == ["--"]:
        args = args[1:]
    if not args:
        raise RuntimeError("expected a command")

    fds = []
    try:
        found = False
        for index, argument in enumerate(args):
            position = argument.find(TOKEN)
            if position < 0:
                continue
            path = argument[position + len(TOKEN):]
            if not path:
                raise RuntimeError("missing encrypted file path")
            fd = os.memfd_create("portmason-handoff", os.MFD_CLOEXEC)
            fds.append(fd)
            with os.fdopen(os.dup(fd), "w") as stream:
                stream.write(decrypt(path))
            args[index] = f"{argument[:position]}/proc/{os.getpid()}/fd/{fd}"
            found = True
        if not found:
            raise RuntimeError(f"expected an argument containing {TOKEN}<path>")
        return subprocess.run(args).returncode
    finally:
        for fd in fds:
            os.close(fd)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
        print(f"encrypted argument handoff failed: {exc}", file=sys.stderr)
        raise SystemExit(2)
