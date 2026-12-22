"""Optional Prometheus metrics: scraped directly, fail-safe by design.

The backend is a long-lived service, so Prometheus scrapes `GET /metrics` on it
(FINDINGS.md defect 2). It used to push to a Pushgateway; a push replaces the
whole group, so the first push after a restart erased the previous process's
counters and a dead container's group lingered as a ghost.

Two kinds of series are exposed:

  * In-process counters and histograms (`sr_*_total`, `*_seconds`). These start
    at zero with each process. Use `rate()` / `increase()` on them, which
    handle the reset; never read their raw value as "all time".
  * Gauges read from the run database at scrape time (`sr_runs_recorded`,
    `sr_equations_recorded`, `sr_last_best_test_r2`, `sr_runs_orphaned`).
    These survive restarts,
    because the database does. A crash can no longer erase its own evidence.

Hard rule: monitoring must never take the app down. If `prometheus-client` is
missing this module degrades to no-ops, and every failure is swallowed.

Config (env):
  PUSHGATEWAY_URL   optional legacy push target. Unset or empty (the default)
                    means no pushing. Do not scrape and push the same series.
  PUSH_INTERVAL_S   background push cadence, seconds (default 10)
  METRICS_JOB       pushgateway job label (default sr_lab_backend)
  METRICS_INSTANCE  host label on sr_build_info (default HOSTNAME)
"""

import logging
import os
import socket
import threading
import time

log = logging.getLogger("sr_lab.metrics")

# --- optional dependency -------------------------------------------------
try:
    from prometheus_client import (
        CollectorRegistry,
        Counter,
        Gauge,
        Histogram,
        generate_latest,
        push_to_gateway,
    )
    from prometheus_client.core import GaugeMetricFamily
    _HAVE_CLIENT = True
except Exception:  # ImportError, or any partial-install breakage
    _HAVE_CLIENT = False

_GATEWAY = os.getenv("PUSHGATEWAY_URL", "").strip()
_JOB = os.getenv("METRICS_JOB", "sr_lab_backend")
_INSTANCE = os.getenv("METRICS_INSTANCE") or os.getenv("HOSTNAME") or socket.gethostname() or "backend"
try:
    _INTERVAL = max(2.0, float(os.getenv("PUSH_INTERVAL_S", "10")))
except ValueError:
    _INTERVAL = 10.0

ENABLED = _HAVE_CLIENT
PUSH_ENABLED = ENABLED and bool(_GATEWAY)

# Runs this process is executing right now. Kept as a plain number as well as
# the gauge so the database collector can tell a live run from an orphaned row.
_active_lock = threading.Lock()
_active_n = 0


def _active_delta(d):
    global _active_n
    with _active_lock:
        _active_n = max(0, _active_n + d)


def active_runs():
    with _active_lock:
        return _active_n

# --- metric definitions --------------------------------------------------
# Guarded so an import of this module never fails even if prometheus_client is
# half-present. When disabled, every public function below is a no-op.
if ENABLED:
    registry = CollectorRegistry()

    RUNS_STARTED = Counter(
        "sr_runs_started_total", "Symbolic-regression runs started",
        ["dataset"], registry=registry,
    )
    RUNS_FINISHED = Counter(
        "sr_runs_finished_total", "Runs that reached a terminal state",
        ["dataset", "status"], registry=registry,  # status: finished|failed
    )
    RUN_DURATION = Histogram(
        "sr_run_duration_seconds", "Wall-clock duration of a run",
        ["dataset"],
        buckets=(1, 5, 10, 30, 60, 120, 300, 600, 1200),
        registry=registry,
    )
    ACTIVE_RUNS = Gauge(
        "sr_active_runs", "Runs currently executing", registry=registry,
    )
    EQUATIONS_FOUND = Counter(
        "sr_equations_discovered_total", "Ranked equations persisted",
        ["dataset"], registry=registry,
    )
    MEMORIES_WRITTEN = Counter(
        "sr_memories_written_total",
        "Verified laws written to F3IL memory (a new/improved best for a dataset)",
        ["dataset"], registry=registry,
    )
    HTTP_REQUESTS = Counter(
        "sr_http_requests_total", "HTTP requests handled",
        ["method", "path", "status"], registry=registry,
    )
    HTTP_LATENCY = Histogram(
        "sr_http_request_seconds", "HTTP request latency",
        ["method", "path"], registry=registry,
    )
    BUILD_INFO = Gauge(
        "sr_build_info", "Static build/info metric (always 1)",
        ["host"], registry=registry,
    )
    BUILD_INFO.labels(host=_INSTANCE).set(1)

    class _RunDbCollector:
        """Run totals read from DuckDB on every scrape. Never raises."""

        def collect(self):
            try:
                from .db import get_conn
                with get_conn() as conn:
                    by_status = conn.execute(
                        "SELECT status, count(*) FROM runs GROUP BY status"
                    ).fetchall()
                    n_eq = conn.execute("SELECT count(*) FROM equations").fetchone()[0]
                    best = conn.execute(
                        "SELECT r.dataset_id, max(e.test_r2) FROM runs r "
                        "JOIN equations e ON e.run_id = r.id "
                        "WHERE r.id IN (SELECT max(id) FROM runs "
                        "               WHERE status = 'finished' GROUP BY dataset_id) "
                        "GROUP BY r.dataset_id"
                    ).fetchall()
            except Exception as exc:
                log.debug("run database metrics skipped: %s", exc)
                return
            counts = {"running": 0, "finished": 0, "failed": 0}
            for status, n in by_status:
                counts[str(status)] = int(n)
            g = GaugeMetricFamily(
                "sr_runs_recorded", "Runs in the run database, by status",
                labels=["status"],
            )
            for status, n in sorted(counts.items()):
                g.add_metric([status], n)
            yield g
            yield GaugeMetricFamily(
                "sr_equations_recorded", "Ranked equations in the run database",
                value=int(n_eq),
            )
            r2 = GaugeMetricFamily(
                "sr_last_best_test_r2",
                "Best held-out R^2 from the most recent finished run",
                labels=["dataset"],
            )
            for dataset, v in best:
                if v is not None and v == v:   # skip NULL and NaN
                    r2.add_metric([str(dataset)], float(v))
            yield r2
            yield GaugeMetricFamily(
                "sr_runs_orphaned",
                "Rows still marked running that no live thread is executing "
                "(a run lost to a crash or restart)",
                value=max(0, counts["running"] - active_runs()),
            )

    registry.register(_RunDbCollector())


def render():
    """Prometheus text exposition of the registry, or None when disabled."""
    if not ENABLED:
        return None
    try:
        return generate_latest(registry)
    except Exception as exc:
        log.debug("metrics render failed: %s", exc)
        return None


def _push():
    """Push the whole registry to the gateway. Never raises."""
    if not PUSH_ENABLED:
        return
    try:
        push_to_gateway(
            _GATEWAY, job=_JOB,
            grouping_key={"instance": _INSTANCE},
            registry=registry, timeout=3,
        )
    except Exception as exc:  # unreachable gateway, DNS, timeout, anything
        log.debug("metrics push skipped: %s", exc)


def _pusher_loop():
    while True:
        time.sleep(_INTERVAL)
        _push()


def init():
    """Log the metrics mode; start the legacy pusher only if configured."""
    if not ENABLED:
        log.info("metrics disabled: prometheus-client is not installed")
        return
    if not PUSH_ENABLED:
        log.info("metrics served at /metrics for scraping (no pushgateway)")
        return
    t = threading.Thread(target=_pusher_loop, name="metrics-pusher", daemon=True)
    t.start()
    log.info("metrics push enabled → %s (job=%s instance=%s)", _GATEWAY, _JOB, _INSTANCE)
    _push()


def push_now():
    """Fire an out-of-band push (e.g. right after a run finishes)."""
    if not PUSH_ENABLED:
        return
    threading.Thread(target=_push, name="metrics-push-now", daemon=True).start()


# --- instrumentation entry points (all no-op when disabled) --------------
def run_started(dataset):
    if not ENABLED:
        return
    try:
        _active_delta(+1)
        RUNS_STARTED.labels(dataset=dataset).inc()
        ACTIVE_RUNS.inc()
        push_now()
    except Exception:
        pass


def run_finished(dataset, duration_s, best_test_r2, n_equations):
    if not ENABLED:
        return
    try:
        _active_delta(-1)
        RUNS_FINISHED.labels(dataset=dataset, status="finished").inc()
        RUN_DURATION.labels(dataset=dataset).observe(max(0.0, duration_s))
        ACTIVE_RUNS.dec()
        if n_equations:
            EQUATIONS_FOUND.labels(dataset=dataset).inc(n_equations)
        push_now()
    except Exception:
        pass


def run_failed(dataset, duration_s):
    if not ENABLED:
        return
    try:
        _active_delta(-1)
        RUNS_FINISHED.labels(dataset=dataset, status="failed").inc()
        RUN_DURATION.labels(dataset=dataset).observe(max(0.0, duration_s))
        ACTIVE_RUNS.dec()
        push_now()
    except Exception:
        pass


def memory_written(dataset):
    if not ENABLED:
        return
    try:
        MEMORIES_WRITTEN.labels(dataset=dataset).inc()
        push_now()
    except Exception:
        pass


def http_observed(method, path, status, seconds):
    if not ENABLED:
        return
    try:
        HTTP_REQUESTS.labels(method=method, path=path, status=str(status)).inc()
        HTTP_LATENCY.labels(method=method, path=path).observe(max(0.0, seconds))
    except Exception:
        pass
