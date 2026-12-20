"""Tiny local web server for Just Another Bad Mouse Hub.

Serves ./web on http://127.0.0.1:<port>/ (this computer only) and opens it in
Chrome or Edge, which support WebHID. The browser talks to the mouse
directly; this server never touches the mouse.
"""
import http.server
import os
import shutil
import subprocess
import sys
import urllib.request
import webbrowser
from functools import partial

ROOT = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(ROOT, "web")
PORT = int(os.environ.get("MOUSE_HUB_PORT", "8913"))
URL = f"http://127.0.0.1:{PORT}/"
PING = "/__mouse_hub_ping"


class Handler(http.server.SimpleHTTPRequestHandler):
    # Fixed MIME types: Windows' registry can map .js to text/plain.
    extensions_map = {
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".json": "application/json",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".ico": "image/x-icon",
        "": "application/octet-stream",
    }

    def do_GET(self):
        if self.path == PING:
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok")
            return
        super().do_GET()

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, fmt, *args):
        pass  # keep the console quiet


def find_browser():
    candidates = []
    for env in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"):
        base = os.environ.get(env)
        if base:
            candidates.append(os.path.join(base, "Google", "Chrome", "Application", "chrome.exe"))
    for env in ("PROGRAMFILES(X86)", "PROGRAMFILES"):
        base = os.environ.get(env)
        if base:
            candidates.append(os.path.join(base, "Microsoft", "Edge", "Application", "msedge.exe"))
    for path in candidates:
        if os.path.isfile(path):
            return path
    return shutil.which("chrome") or shutil.which("msedge")


def open_app():
    if os.environ.get("MOUSE_HUB_NO_BROWSER"):
        return
    browser = find_browser()
    if browser:
        # --app gives a clean window without tabs or an address bar.
        subprocess.Popen([browser, f"--app={URL}", "--window-size=1180,900"])
    else:
        print("Chrome or Edge not found. Opening the default browser (it needs WebHID support).")
        webbrowser.open(URL)


def already_running():
    try:
        with urllib.request.urlopen(URL.rstrip("/") + PING, timeout=1) as r:
            return r.read() == b"ok"
    except Exception:
        return False


def main():
    if already_running():
        print(f"Already running at {URL}, opening it.")
        open_app()
        return
    handler = partial(Handler, directory=WEB)
    try:
        server = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), handler)
    except OSError as e:
        print(f"Could not start on port {PORT}: {e}")
        print("Set another port with:  set MOUSE_HUB_PORT=8914  and run again.")
        sys.exit(1)
    print(f"Just Another Bad Mouse Hub is running at {URL}")
    print("Close this window (or press Ctrl+C) to stop it.")
    open_app()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
