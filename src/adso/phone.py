"""Share the phone companion with your own devices over Tailscale.

`adso phone on` asks Tailscale Serve to publish one path, ``/m``, of the local
web server at an HTTPS address that only devices signed in to your tailnet can
open. Nothing else is shared: the rest of the web UI can edit the catalogue
and has no login. HTTPS also matters because iOS only lets a web app keep
working offline when it was loaded over HTTPS.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import urllib.error
import urllib.request
from pathlib import Path

from .errors import AdsoError
from .service import DEFAULT_PORT

MOUNT = "/m"
# The Mac app ships its command line tool inside the bundle.
MAC_CLI = Path("/Applications/Tailscale.app/Contents/MacOS/Tailscale")


def find_tailscale() -> str:
    found = shutil.which("tailscale")
    if found:
        return found
    if MAC_CLI.is_file():
        return str(MAC_CLI)
    raise AdsoError(
        "Tailscale isn't installed on this computer.",
        hint="Install it here and on your phone (https://tailscale.com/download), sign in to both "
        "with the same account, then run `adso phone on` again.",
    )


def device_url(tailscale: str) -> str:
    """The companion's address on your tailnet."""
    result = subprocess.run([tailscale, "status", "--json"], capture_output=True, text=True)
    try:
        info = json.loads(result.stdout)
    except ValueError:
        info = {}
    name = ((info.get("Self") or {}).get("DNSName") or "").rstrip(".")
    if info.get("BackendState") != "Running" or not name:
        raise AdsoError("Tailscale isn't connected.", hint="Open Tailscale, sign in, then try again.")
    return f"https://{name}{MOUNT}/"


def check_server(port: int) -> None:
    """Fail early when Adso isn't running, or is running a version without the companion."""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}{MOUNT}/", timeout=5):
            return
    except urllib.error.HTTPError as exc:
        raise AdsoError(
            f"The server on port {port} doesn't have the phone companion.",
            hint="If you just upgraded, run `adso service restart`, then try again.",
        ) from exc
    except OSError as exc:
        raise AdsoError(
            f"Adso isn't running on port {port}.",
            hint="Run `adso service install` to keep it running, or pass --port for a server you started yourself.",
        ) from exc


def turn_on(port: int = DEFAULT_PORT) -> str:
    """Publish ``/m`` to the tailnet and return its address."""
    tailscale = find_tailscale()
    check_server(port)
    url = device_url(tailscale)
    # Not captured: the first time, Tailscale prints a link to allow HTTPS and waits.
    result = subprocess.run(
        [tailscale, "serve", "--bg", f"--set-path={MOUNT}", f"http://127.0.0.1:{port}{MOUNT}"]
    )
    if result.returncode != 0:
        raise AdsoError("Tailscale couldn't share the companion.", hint="Its message above says why.")
    return url


def turn_off() -> None:
    result = subprocess.run([find_tailscale(), "serve", f"--set-path={MOUNT}", "off"])
    if result.returncode != 0:
        raise AdsoError("Tailscale couldn't stop sharing the companion.", hint="Its message above says why.")
