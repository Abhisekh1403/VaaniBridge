from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
import urllib.request
from datetime import datetime

from app.config import get_settings


_SKIP_FIELDS = {"message", "level", "name", "pid", "tid", "timestamp", "code.file.path",
                "code.function.name", "code.line.number"}


def _pretty_worker_logs(stream) -> None:
    """The worker logs JSON in "start" mode; print it as short readable lines instead."""
    for raw in iter(stream.readline, ""):
        line = raw.rstrip()
        try:
            rec = json.loads(line)
        except ValueError:
            print(line, flush=True)
            continue
        if not isinstance(rec, dict) or "message" not in rec:
            print(line, flush=True)
            continue
        try:
            when = datetime.fromisoformat(rec["timestamp"]).astimezone().strftime("%H:%M:%S")
        except (KeyError, ValueError):
            when = datetime.now().strftime("%H:%M:%S")
        extra = " ".join(f"{k}={v}" for k, v in rec.items() if k not in _SKIP_FIELDS)
        print(f"{when} {rec.get('level', ''):<7} {rec['message']}{'  ' + extra if extra else ''}", flush=True)


def _announce_when_ready(port: int, server: subprocess.Popen) -> None:
    """Print the one address to open, once the page really answers."""
    url = f"http://localhost:{port}"
    deadline = time.time() + 30
    while time.time() < deadline and server.poll() is None:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=1):
                print(f"\n[VaaniBridge] Ready. Open {url} in Chrome or Edge.\n", flush=True)
                return
        except OSError:
            time.sleep(0.3)
    if server.poll() is None:
        print(f"[VaaniBridge] The web server hasn't answered yet; try {url} in a moment.", flush=True)


def main() -> int:
    s = get_settings()
    debug = len(sys.argv) > 1 and sys.argv[1] == "dev"
    # LiveKit Agents 1.9.2 retired the worker's "dev" mode (no more auto-reload), so always
    # use "start" and only change how much it logs.
    worker_args = ["start", "--log-level", "debug" if debug else "info"]
    env = {**os.environ, "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8"}
    procs: list[subprocess.Popen] = []

    for name in s.missing():
        print(f"[VaaniBridge] {name} is not set in .env", flush=True)

    # Uvicorn's own startup lines print the bind address (e.g. http://0.0.0.0:3000), which a
    # browser can't open, so they are hidden; errors still show. We announce the real URL below.
    server = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "app.main:app", "--host", os.environ.get("HOST", "127.0.0.1"),
         "--port", str(s.port), "--log-level", "warning"], env=env)
    procs.append(server)
    threading.Thread(target=_announce_when_ready, args=(s.port, server), daemon=True).start()

    if s.livekit_ready:
        worker = subprocess.Popen([sys.executable, "-m", "app.agent", *worker_args], env=env,
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                  text=True, encoding="utf-8", errors="replace")
        threading.Thread(target=_pretty_worker_logs, args=(worker.stdout,), daemon=True).start()
        procs.append(worker)
        print(f"[VaaniBridge] Interpreter worker starting ({'debug logs' if debug else 'normal logs'}) and registering with LiveKit Cloud", flush=True)
    else:
        print("[VaaniBridge] LiveKit Cloud keys missing: the page opens, but nobody will interpret.", flush=True)

    try:
        while all(p.poll() is None for p in procs):
            time.sleep(0.5)
    except KeyboardInterrupt:
        pass
    finally:
        for p in procs:
            if p.poll() is None:
                p.terminate()
        for p in procs:
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                p.kill()
    return next((p.returncode for p in procs if p.returncode), 0) or 0


if __name__ == "__main__":
    raise SystemExit(main())
