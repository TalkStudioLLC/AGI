"""Organic memory write-back — fail-safe client for the F3IL memory bridge.

When an SR run discovers a held-out-verified law that beats the prior best for
its dataset, the engine calls remember() here to feed it into F3!L's memory.
Same hard rule as metrics: this must NEVER take a run down. The POST happens on
a background daemon thread with a short timeout, and every failure (bridge
down, DNS, timeout, unset URL) is swallowed. A skipped write costs nothing but
a debug log line.

Config (env):
  MEMORY_API_URL   default http://memory-api:4300 (empty string disables)
  MEMORY_API_TOKEN bearer token the bridge requires (falls back to F3IL_API_TOKEN)
  MEMORY_TIMEOUT_S request timeout, seconds (default 3)
"""

import json
import logging
import os
import threading
import urllib.parse
import urllib.request

log = logging.getLogger("sr_lab.memory")

_URL = os.getenv("MEMORY_API_URL", "http://memory-api:4300").strip().rstrip("/")
try:
    _TIMEOUT = max(1.0, float(os.getenv("MEMORY_TIMEOUT_S", "3")))
except ValueError:
    _TIMEOUT = 3.0

_TOKEN = (os.getenv("MEMORY_API_TOKEN") or os.getenv("F3IL_API_TOKEN") or "").strip()

ENABLED = bool(_URL)


def _auth_headers():
    return {"Authorization": f"Bearer {_TOKEN}"} if _TOKEN else {}


def _post(payload, on_success=None):
    """Best-effort POST /remember. Never raises.

    `on_success` runs only after the bridge answered 2xx, so callers can count
    confirmed writes rather than attempts (FINDINGS.md defect 4).
    """
    try:
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            f"{_URL}/remember", data=data,
            headers={"Content-Type": "application/json", **_auth_headers()},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=_TIMEOUT) as resp:
            resp.read()
            landed = 200 <= resp.status < 300
    except Exception as exc:  # bridge down, timeout, DNS, 4xx/5xx, anything
        log.debug("memory write skipped: %s", exc)
        return
    if landed and on_success is not None:
        try:
            on_success()
        except Exception as exc:
            log.debug("memory write callback failed: %s", exc)


def remember(content, context="general", type="episodic",
             emotional_weight=0.0, tags=None, on_success=None):
    """Fire-and-forget memory write. Returns immediately; no-op when disabled.

    `on_success` is called (on the writer thread) only once the write is
    confirmed by the bridge. It is never called when disabled or on failure.
    """
    if not ENABLED or not content:
        return
    payload = {
        "content": content,
        "context": context,
        "type": type,
        "emotional_weight": emotional_weight,
    }
    if tags:
        payload["tags"] = tags
    threading.Thread(target=_post, args=(payload, on_success),
                     name="memory-remember", daemon=True).start()


def recall(query, context=None, limit=3):
    """Blocking, best-effort memory read. Returns a list of hits (or []).

    Meant to be called off the request path (e.g. on a run's background
    thread). Never raises; a down bridge just yields no prior knowledge.
    """
    if not ENABLED or not query:
        return []
    try:
        params = {"query": query, "limit": limit}
        if context:
            params["context"] = context
        url = f"{_URL}/recall?" + urllib.parse.urlencode(params)
        req = urllib.request.Request(url, headers=_auth_headers())
        with urllib.request.urlopen(req, timeout=_TIMEOUT) as resp:
            data = json.loads(resp.read())
        return data.get("results", []) or []
    except Exception as exc:
        log.debug("memory recall skipped: %s", exc)
        return []
