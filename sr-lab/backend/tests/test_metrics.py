"""Run totals survive a backend restart, and lost runs stay visible.

FINDINGS.md defect 2: counters used to reset on restart and the crash erased
its own evidence. Needs the backend's dependencies (duckdb, prometheus-client);
run it in the backend image from sr-lab/backend:

    python tests/test_metrics.py      (exit 0 = all passed)
"""
import importlib
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ.pop("PUSHGATEWAY_URL", None)

from app import db  # noqa: E402

tmp = tempfile.mkdtemp(prefix="srlab-metrics-test-")
db.DATA_DIR = Path(tmp)
db.DB_PATH = Path(tmp) / "srlab.duckdb"
db.init_db()

from app import metrics  # noqa: E402

FAILS = []


def check(name, cond, detail=""):
    print(("PASS  " if cond else "FAIL  ") + name + (f"  [{detail}]" if detail and not cond else ""))
    if not cond:
        FAILS.append(name)


def value(text, series):
    for line in text.splitlines():
        if line.startswith(series + " "):
            return float(line.split()[-1])
    return None


def scrape():
    body = metrics.render()
    return body.decode() if body else ""


def add_run(status):
    with db.get_conn() as conn:
        rid = conn.execute("SELECT nextval('seq_run_id')").fetchone()[0]
        conn.execute(
            "INSERT INTO runs (id, dataset_id, status, config) VALUES (?, 'd', ?, '{}')",
            [rid, status],
        )
    return rid


check("metrics are enabled without a pushgateway", metrics.ENABLED and not metrics.PUSH_ENABLED)

t = scrape()
check("empty database reports zero runs", value(t, 'sr_runs_recorded{status="finished"}') == 0.0)
check("empty database reports no orphans", value(t, "sr_runs_orphaned") == 0.0)

# Two finished, one failed, one genuinely running in this process.
add_run("finished"); add_run("finished"); add_run("failed")
add_run("running"); metrics.run_started("d")
with db.get_conn() as conn:
    conn.execute(
        "INSERT INTO equations (run_id, rank, expression_raw, expression_simplified, test_r2) "
        "VALUES (1, 1, 'x', 'x', 0.99), (2, 1, 'y', 'y', 0.5), (2, 2, 'z', 'z', 0.75)"
    )

t = scrape()
check("finished runs come from the database", value(t, 'sr_runs_recorded{status="finished"}') == 2.0)
check("failed runs come from the database", value(t, 'sr_runs_recorded{status="failed"}') == 1.0)
check("equations come from the database", value(t, "sr_equations_recorded") == 3.0)
check("a live run is not an orphan", value(t, "sr_runs_orphaned") == 0.0)
check("in-process counter counted the start", value(t, 'sr_runs_started_total{dataset="d"}') == 1.0)

# Simulate the crash: the process dies mid-run and a fresh one starts.
metrics = importlib.reload(metrics)
t = scrape()
check("in-process counters start empty after a restart",
      value(t, 'sr_runs_started_total{dataset="d"}') is None)
check("finished total survives the restart", value(t, 'sr_runs_recorded{status="finished"}') == 2.0)
check("failed total survives the restart", value(t, 'sr_runs_recorded{status="failed"}') == 1.0)
check("equations survive the restart", value(t, "sr_equations_recorded") == 3.0)
check("best R2 is the latest finished run's best, and survives the restart",
      value(t, 'sr_last_best_test_r2{dataset="d"}') == 0.75)
check("the run lost to the restart shows as an orphan", value(t, "sr_runs_orphaned") == 1.0)

# A new run in the new process is live, the old row is still the only orphan.
add_run("running"); metrics.run_started("d")
check("a new live run does not hide the orphan", value(scrape(), "sr_runs_orphaned") == 1.0)
metrics.run_failed("d", 1.0)
with db.get_conn() as conn:
    conn.execute("UPDATE runs SET status = 'failed' WHERE id = (SELECT max(id) FROM runs)")
check("orphan count is stable after that run ends", value(scrape(), "sr_runs_orphaned") == 1.0)

# A broken database must not break the scrape.
db.DB_PATH = Path(tmp) / "missing-dir" / "nope.duckdb"
t = scrape()
check("scrape still answers when the database is unreachable", "sr_build_info" in t)
check("database gauges are absent rather than wrong", value(t, "sr_runs_orphaned") is None)

print()
print("ALL PASSED" if not FAILS else f"{len(FAILS)} FAILED: {FAILS}")
sys.exit(1 if FAILS else 0)
