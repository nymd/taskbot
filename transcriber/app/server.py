import functools
import json
import logging
import multiprocessing
import os
import queue
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .device import pick_device
from .pipeline import _readable_wav, run, write_atomic

log = logging.getLogger("transcriber")

ID_RE = re.compile(r"^mtg_\d{8}-\d{6}$")


def default_engine_factory(model, cpu_threads, language):
    from .engine import WhisperXEngine

    return functools.partial(
        WhisperXEngine, model_name=model, cpu_threads=cpu_threads, language=language
    )


def child_env_for(device: str) -> tuple[dict[str, str], str]:
    # Map the device picked in the parent to the child's CUDA view. nvidia-smi
    # numbers GPUs in PCI bus order while CUDA defaults to FASTEST_FIRST, so pin
    # the order and hide every other GPU; the engine then runs on cuda:0.
    if device.startswith("cuda"):
        _, _, idx = device.partition(":")
        gpu = idx if idx else "0"
        return (
            {"CUDA_DEVICE_ORDER": "PCI_BUS_ID", "CUDA_VISIBLE_DEVICES": gpu},
            "cuda:0",
        )
    return ({"CUDA_VISIBLE_DEVICES": ""}, "cpu")


def _child_entry(result_q, meetings_dir, job_id, device, engine_factory, model):
    try:
        env_updates, engine_device = child_env_for(device)
        os.environ.update(env_updates)
        meeting_dir = os.path.join(meetings_dir, job_id)
        engine = engine_factory(engine_device)
        try:
            result = run(meeting_dir, engine, {"model": model, "device": device})
            write_atomic(os.path.join(meeting_dir, "transcript.json"), result)
        finally:
            engine.close()
    except BaseException as e:
        try:
            result_q.put(("error", str(e)[:500]))
        except Exception:
            pass
        sys.exit(1)
    result_q.put(("ok", None))


def _run_isolated(meetings_dir, job_id, device, engine_factory, model):
    ctx = multiprocessing.get_context("spawn")
    result_q = ctx.Queue()
    proc = ctx.Process(
        target=_child_entry,
        args=(result_q, meetings_dir, job_id, device, engine_factory, model),
    )
    proc.start()
    msg = None
    while msg is None and proc.is_alive():
        try:
            msg = result_q.get(timeout=0.1)
        except queue.Empty:
            continue
    proc.join()
    if msg is None:
        try:
            msg = result_q.get(timeout=5)
        except queue.Empty:
            msg = None
    result_q.close()
    if msg is not None and msg[0] == "ok":
        return
    if msg is not None and msg[0] == "error":
        raise RuntimeError(msg[1])
    raise RuntimeError(f"worker exited with code {proc.exitcode}")


def make_server(
    meetings_dir,
    port,
    engine_factory=None,
    device_setting=None,
    min_free_mb=None,
    isolate=True,
):
    if device_setting is None:
        device_setting = os.environ.get("TRANSCRIBE_DEVICE", "auto")
    if min_free_mb is None:
        min_free_mb = int(os.environ.get("TRANSCRIBE_MIN_FREE_MB", "7000"))
    model = os.environ.get("TRANSCRIBE_MODEL", "large-v3-turbo")
    cpu_threads = int(os.environ.get("TRANSCRIBE_CPU_THREADS", "16"))
    language = os.environ.get("TRANSCRIBE_LANGUAGE", "en")
    if engine_factory is None:
        engine_factory = default_engine_factory(model, cpu_threads, language)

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
                log.info("job %s start device=%s isolate=%s", job_id, device, isolate)
                if isolate:
                    _run_isolated(meetings_dir, job_id, device, engine_factory, model)
                else:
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
