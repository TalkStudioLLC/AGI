"""memory_client.remember() reports success only for a confirmed write.

FINDINGS.md defect 4: the "verified laws remembered" counter used to count
attempts. Standard library only; run from sr-lab/backend:

    python tests/test_memory_client.py      (exit 0 = all passed)
"""
import importlib
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

STATUS = {"code": 201}


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.send_response(STATUS["code"])
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *a):
        pass


def load(url):
    os.environ["MEMORY_API_URL"] = url
    os.environ["MEMORY_TIMEOUT_S"] = "1"
    import app.memory_client as mc
    return importlib.reload(mc)


def attempt(mc):
    hits = []
    mc.remember("a verified law", context="test", on_success=lambda: hits.append(1))
    time.sleep(1.6)
    return len(hits)


def main():
    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}"
    failed = 0

    def check(name, ok):
        nonlocal failed
        print(("PASS  " if ok else "FAIL  ") + name)
        failed += 0 if ok else 1

    STATUS["code"] = 201
    check("bridge answers 201 -> counted once", attempt(load(url)) == 1)
    STATUS["code"] = 500
    check("bridge answers 500 -> not counted", attempt(load(url)) == 0)
    STATUS["code"] = 401
    check("bridge answers 401 -> not counted", attempt(load(url)) == 0)
    server.shutdown()
    server.server_close()
    check("bridge down -> not counted", attempt(load(url)) == 0)
    check("bridge disabled (empty URL) -> not counted", attempt(load("")) == 0)

    print("\nFAILED" if failed else "\nPASSED: memory writes are counted only when confirmed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
