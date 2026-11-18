import json
import logging
import os
import queue
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .device import pick_device
from .pipeline import run, write_atomic

log = logging.getLogger("transcriber")

ID_RE = re.compile(r"^mtg_\d{8}-\d{6}$")


def _readable_wav(path: str) -> bool:
    try:
        return os.path.getsize(path) > 44
    except OSError:
        return False


def make_server(meetings_dir, port, engine_factory=None, device_setting=None, min_free_mb=None):
    if device_setting is None:
        device_setting = os.environ.get("TRANSCRIBE_DEVICE", "auto")
    if min_free_mb is None:
        min_free_mb = int(os.environ.get("TRANSCRIBE_MIN_FREE_MB", "7000"))
    model = os.environ.get("TRANSCRIBE_MODEL", "large-v3-turbo")
    cpu_threads = int(os.environ.get("TRANSCRIBE_CPU_THREADS", "16"))
    if engine_factory is None:
        from .engine import WhisperXEngine

        def engine_factory(device, _model=model, _threads=cpu_threads):
            return WhisperXEngine(device, model_name=_model, cpu_threads=_threads)

    jobs: dict[str, dict] = {}
    lock = threading.Lock()
    q: queue.Queue = queue.Queue()

    def worker():
        while True:
            job_id = q.get()
            meeting_dir = os.path.join(meetings_dir, job_id)
            with lock:
                job = jobs.get(job_id)
            if job is None:
                q.task_done()
                continue
            job["status"] = "running"
            started = time.time()
            try:
                device = pick_device(device_setting, min_free_mb)
                job["device"] = device
                log.info("job %s start device=%s", job_id, device)
                engine = engine_factory(device)
                try:
                    result = run(meeting_dir, engine, {"model": model, "device": device})
                    write_atomic(os.path.join(meeting_dir, "transcript.json"), result)
                finally:
                    engine.close()
                job["status"] = "done"
                log.info("job %s done device=%s duration=%.1fs", job_id, device, time.time() - started)
            except Exception as e:
                job["status"] = "error"
                job["error"] = str(e)[:500]
                log.exception("job %s failed", job_id)
            q.task_done()

    threading.Thread(target=worker, daemon=True).start()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            return

        def _send(self, code, obj):
            body = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/health":
                self._send(200, {"ok": True})
                return
            if self.path.startswith("/jobs/"):
                job_id = self.path[len("/jobs/"):]
                if not ID_RE.match(job_id):
                    self._send(404, {"error": "bad id"})
                    return
                transcript = os.path.join(meetings_dir, job_id, "transcript.json")
                if os.path.exists(transcript):
                    self._send(200, {"id": job_id, "status": "done"})
                    return
                with lock:
                    job = jobs.get(job_id)
                if job is None:
                    self._send(404, {"error": "unknown job"})
                    return
                out = {"id": job_id, "status": job["status"]}
                if job.get("error"):
                    out["error"] = job["error"]
                if job.get("device"):
                    out["device"] = job["device"]
                self._send(200, out)
                return
            self._send(404, {"error": "not found"})

        def do_POST(self):
            if self.path != "/jobs":
                self._send(404, {"error": "not found"})
                return
            length = int(self.headers.get("Content-Length", 0) or 0)
            raw = self.rfile.read(length) if length else b""
            try:
                payload = json.loads(raw or b"{}")
            except ValueError:
                self._send(404, {"error": "bad request"})
                return
            job_id = payload.get("id")
            if not isinstance(job_id, str) or not ID_RE.match(job_id):
                self._send(404, {"error": "bad id"})
                return
            meeting_dir = os.path.join(meetings_dir, job_id)
            if os.path.exists(os.path.join(meeting_dir, "transcript.json")):
                self._send(200, {"id": job_id, "status": "done"})
                return
            with lock:
                job = jobs.get(job_id)
                if job is not None and job["status"] in ("queued", "running"):
                    self._send(200, {"id": job_id, "status": job["status"]})
                    return
            mic = os.path.join(meeting_dir, "mic.wav")
            remote = os.path.join(meeting_dir, "remote.wav")
            if not _readable_wav(mic) and not _readable_wav(remote):
                self._send(404, {"error": "no audio"})
                return
            with lock:
                jobs[job_id] = {"status": "queued"}
            q.put(job_id)
            self._send(202, {"id": job_id, "status": "queued"})

    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    return server


def main():
    logging.basicConfig(level=logging.INFO)
    meetings_dir = os.environ.get("MEETINGS_DIR", "/meetings")
    port = int(os.environ.get("PORT", "8772"))
    server = make_server(meetings_dir, port)
    log.info("transcriber listening on 0.0.0.0:%d meetings=%s", port, meetings_dir)
    server.serve_forever()


if __name__ == "__main__":
    main()
