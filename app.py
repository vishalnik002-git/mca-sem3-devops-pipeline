"""DevOps Pipeline Dashboard — local verification and optional Docker build."""
import csv
import io
import os
import platform
import sqlite3
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from flask import Flask, Response, jsonify, render_template, request

ROOT = Path(__file__).resolve().parent
DB = Path(os.environ.get("DEVOPS_DB", ROOT / "data" / "pipeline.db"))
APP_STARTED = time.monotonic()
app = Flask(__name__)
run_lock = threading.Lock()


class ManagedConnection:
    """Wrapper around sqlite3 connection to ensure connections are closed on context exit."""

    def __init__(self, conn):
        self.conn = conn

    def __enter__(self):
        return self.conn

    def __exit__(self, exc_type, exc_val, exc_tb):
        try:
            if exc_type is None:
                self.conn.commit()
            else:
                self.conn.rollback()
        finally:
            self.conn.close()

    def __getattr__(self, name):
        return getattr(self.conn, name)


def connect():
    DB.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB, timeout=20)
    conn.row_factory = sqlite3.Row
    conn.execute("""CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        duration_ms INTEGER,
        output TEXT NOT NULL DEFAULT ''
    )""")
    conn.commit()
    return ManagedConnection(conn)


def init_db():
    with connect():
        pass


def clock():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def update_run(run_id, **updates):
    with connect() as db:
        keys = list(updates)
        db.execute(
            f"UPDATE runs SET {', '.join(k + '=?' for k in keys)} WHERE id=?",
            [updates[k] for k in keys] + [run_id],
        )


def worker(run_id, kind):
    started = time.monotonic()
    if kind == "tests":
        command = [os.environ.get("PYTHON", sys.executable), "-m", "pytest", "-v"]
        timeout = 90
    else:
        command = ["docker", "build", "-t", "mca-devops-app:local", "."]
        timeout = 240
    try:
        result = subprocess.run(
            command,
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        output = (result.stdout + "\n" + result.stderr)[-18000:]
        status = "success" if result.returncode == 0 else "failed"
    except (OSError, subprocess.TimeoutExpired) as exc:
        output, status = str(exc), "failed"
    finally:
        update_run(
            run_id,
            status=status,
            output=output,
            finished_at=clock(),
            duration_ms=int((time.monotonic() - started) * 1000),
        )
        run_lock.release()


@app.get("/")
def home():
    return render_template("index.html")


@app.route("/favicon.ico")
def favicon():
    return ("", 204)


@app.get("/api/health")
def health():
    azure_connected = bool(os.environ.get("WEBSITE_SITE_NAME"))
    environment = "Azure App Service" if azure_connected else "Local Development"
    return jsonify(
        status="healthy",
        service="DevOps Pipeline Dashboard",
        uptime_seconds=round(time.monotonic() - APP_STARTED),
        server_time=clock(),
        docker_enabled=os.environ.get("ENABLE_DOCKER_BUILDS") == "1",
        environment=environment,
        azure_connected=azure_connected,
        python_version=platform.python_version(),
    )


@app.get("/api/system-info")
def system_info():
    azure_connected = bool(os.environ.get("WEBSITE_SITE_NAME"))
    runtime_mode = "Azure App Service" if azure_connected else "Local Development"
    artifacts = [
        "Dockerfile",
        "terraform/main.tf",
        ".github/workflows/pipeline.yml",
        "tests/test_app.py",
    ]
    files = {rel: (ROOT / rel).is_file() for rel in artifacts}
    db_size_kb = round(DB.stat().st_size / 1024, 2) if DB.exists() else 0.0
    return jsonify(
        runtime_mode=runtime_mode,
        azure_connected=azure_connected,
        python_version=platform.python_version(),
        db_size_kb=db_size_kb,
        artifacts=files,
    )


@app.get("/api/runs")
def runs():
    with connect() as db:
        records = [dict(r) for r in db.execute("SELECT * FROM runs ORDER BY id DESC LIMIT 50")]
    return jsonify(runs=records)


@app.get("/api/runs/export")
def export_runs():
    with connect() as db:
        records = [dict(r) for r in db.execute("SELECT * FROM runs ORDER BY id DESC")]
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["id", "kind", "status", "started_at", "finished_at", "duration_ms", "output"])
    for r in records:
        writer.writerow([
            r["id"],
            r["kind"],
            r["status"],
            r["started_at"],
            r["finished_at"] or "",
            r["duration_ms"] if r["duration_ms"] is not None else "",
            (r["output"] or "").replace("\r\n", "\n"),
        ])
    return Response(
        buf.getvalue(),
        mimetype="text/csv",
        headers={"Content-Disposition": "attachment; filename=pipeline_audit_report.csv"},
    )


@app.get("/api/stats")
def stats():
    with connect() as db:
        rows = [dict(r) for r in db.execute("SELECT * FROM runs")]
    completed = [r for r in rows if r["status"] != "running"]
    successful = [r for r in completed if r["status"] == "success"]
    return jsonify(
        total=len(rows),
        successful=len(successful),
        failed=sum(r["status"] == "failed" for r in rows),
        running=sum(r["status"] == "running" for r in rows),
        success_rate=round(100 * len(successful) / len(completed)) if completed else None,
        avg_duration_ms=round(sum(r["duration_ms"] or 0 for r in completed) / len(completed))
        if completed
        else None,
    )


@app.post("/api/runs")
def start_run():
    if request.content_type and "application/json" not in request.content_type:
        return jsonify(error="Use JSON request body"), 415
    data = request.get_json(silent=True) or {}
    kind = data.get("kind")
    if kind not in {"tests", "docker"}:
        return jsonify(error="Allowed kinds: tests, docker"), 400
    if kind == "docker" and os.environ.get("ENABLE_DOCKER_BUILDS") != "1":
        return jsonify(error="Docker builds are disabled. Set ENABLE_DOCKER_BUILDS=1 on a trusted local machine."), 403
    if not run_lock.acquire(blocking=False):
        return jsonify(error="Another job is running. Try again after it finishes."), 409
    try:
        with connect() as db:
            cur = db.execute(
                "INSERT INTO runs(kind,status,started_at) VALUES(?,?,?)",
                (kind, "running", clock()),
            )
            run_id = cur.lastrowid
        threading.Thread(target=worker, args=(run_id, kind), daemon=True).start()
        return jsonify(id=run_id, status="running", kind=kind), 202
    except Exception:
        run_lock.release()
        raise


@app.get("/api/runs/<int:run_id>")
def get_run(run_id):
    with connect() as db:
        row = db.execute("SELECT * FROM runs WHERE id=?", (run_id,)).fetchone()
    return (jsonify(dict(row)), 200) if row else (jsonify(error="Run not found"), 404)


@app.errorhandler(404)
def not_found(_error):
    return jsonify(error="Not found"), 404


if __name__ == "__main__":
    init_db()
    port = int(os.environ.get("PORT", "5000"))
    app.run(host="0.0.0.0", port=port, debug=False)
