import http.client
import json
import os
import pickle
import tempfile
import threading
import time
import unittest

from app import server
from app.device import pick_device
from app.engine import WhisperXEngine
from fake_engine import EnvRecordingFactory, FailFactory, OkFactory


def make_wav(path, size=100):
    with open(path, "wb") as f:
        f.write(b"\x00" * size)


def make_meta(dirpath):
    meta = {
        "id": os.path.basename(dirpath),
        "app": "zoom",
        "trigger": "auto",
        "startedAt": 1000000,
        "endedAt": 2000000,
        "mic": {"file": "mic.wav", "node": "in", "startedAt": 1000000},
        "remote": {"file": "remote.wav", "node": "out", "startedAt": 1000000},
    }
    with open(os.path.join(dirpath, "meta.json"), "w") as f:
        json.dump(meta, f)


class Stats:
    def __init__(self):
        self.lock = threading.Lock()
        self.active = 0
        self.max_active = 0
        self.closes = 0


class FakeEngine:
    def __init__(self, stats):
        self.stats = stats

    def transcribe(self, wav):
        if "000001" in wav:
            raise RuntimeError("boom")
        with self.stats.lock:
            self.stats.active += 1
            self.stats.max_active = max(self.stats.max_active, self.stats.active)
        time.sleep(0.2)
        with self.stats.lock:
            self.stats.active -= 1
        return [{"start": 0.0, "end": 1.0, "text": "hello"}]

    def diarize(self, wav):
        return [], {}

    def close(self):
        with self.stats.lock:
            self.stats.closes += 1


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.stats = Stats()
        self.server = server.make_server(
            self.dir, 0, engine_factory=lambda dev: FakeEngine(self.stats),
            device_setting="cpu", isolate=False,
        )
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def _req(self, method, path, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        headers = {}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        conn.request(method, path, body=data, headers=headers)
        resp = conn.getresponse()
        payload = resp.read()
        conn.close()
        return resp.status, json.loads(payload) if payload else {}

    def _meeting(self, mid, mic=True, remote=True):
        d = os.path.join(self.dir, mid)
        os.makedirs(d, exist_ok=True)
        make_meta(d)
        if mic:
            make_wav(os.path.join(d, "mic.wav"))
        if remote:
            make_wav(os.path.join(d, "remote.wav"))
        return d

    def _wait(self, mid, target=("done", "error"), timeout=5):
        deadline = time.time() + timeout
        while time.time() < deadline:
            status, body = self._req("GET", "/jobs/" + mid)
            if status == 200 and body.get("status") in target:
                return body
            time.sleep(0.05)
        self.fail("job %s did not reach %s" % (mid, target))

    def test_bad_id_404(self):
        self.assertEqual(self._req("POST", "/jobs", {"id": "nope"})[0], 404)

    def test_get_bad_id_404(self):
        code, body = self._req("GET", "/jobs/../../etc")
        self.assertEqual(code, 404)
        self.assertEqual(body.get("error"), "bad id")

    def test_both_missing_404(self):
        self._meeting("mtg_20260101-000002", mic=False, remote=False)
        self.assertEqual(self._req("POST", "/jobs", {"id": "mtg_20260101-000002"})[0], 404)

    def test_only_remote_missing_accepted(self):
        self._meeting("mtg_20260101-000003", mic=True, remote=False)
        code, body = self._req("POST", "/jobs", {"id": "mtg_20260101-000003"})
        self.assertEqual(code, 202)
        self.assertEqual(body["status"], "queued")

    def test_good_done_and_repost(self):
        self._meeting("mtg_20260101-000004")
        code, body = self._req("POST", "/jobs", {"id": "mtg_20260101-000004"})
        self.assertEqual(code, 202)
        self.assertEqual(body["status"], "queued")
        again = self._req("POST", "/jobs", {"id": "mtg_20260101-000004"})
        self.assertEqual(again[0], 200)
        self.assertIn(again[1]["status"], ("queued", "running"))
        done = self._wait("mtg_20260101-000004", target=("done",))
        self.assertEqual(done["status"], "done")
        self.assertTrue(os.path.exists(os.path.join(self.dir, "mtg_20260101-000004", "transcript.json")))
        after = self._req("POST", "/jobs", {"id": "mtg_20260101-000004"})
        self.assertEqual(after[0], 200)
        self.assertEqual(after[1]["status"], "done")

    def test_transcript_present_no_job_get_done(self):
        d = self._meeting("mtg_20260101-000005")
        with open(os.path.join(d, "transcript.json"), "w") as f:
            json.dump({"id": "mtg_20260101-000005"}, f)
        code, body = self._req("GET", "/jobs/mtg_20260101-000005")
        self.assertEqual(code, 200)
        self.assertEqual(body["status"], "done")

    def test_fifo_one_at_a_time(self):
        self._meeting("mtg_20260101-000006")
        self._meeting("mtg_20260101-000007")
        self._req("POST", "/jobs", {"id": "mtg_20260101-000006"})
        self._req("POST", "/jobs", {"id": "mtg_20260101-000007"})
        self._wait("mtg_20260101-000006", target=("done",))
        self._wait("mtg_20260101-000007", target=("done",))
        self.assertEqual(self.stats.max_active, 1)

    def test_error_and_rerun_closes(self):
        self._meeting("mtg_20260101-000001")
        code, body = self._req("POST", "/jobs", {"id": "mtg_20260101-000001"})
        self.assertEqual(code, 202)
        err = self._wait("mtg_20260101-000001", target=("error",))
        self.assertEqual(err["status"], "error")
        self.assertIn("boom", err.get("error", ""))
        self.assertEqual(self.stats.closes, 1)
        code2, body2 = self._req("POST", "/jobs", {"id": "mtg_20260101-000001"})
        self.assertEqual(code2, 202)
        self.assertEqual(body2["status"], "queued")
        self._wait("mtg_20260101-000001", target=("error",))
        self.assertEqual(self.stats.closes, 2)

    def test_health(self):
        code, body = self._req("GET", "/health")
        self.assertEqual(code, 200)
        self.assertTrue(body["ok"])

    def test_pick_device(self):
        self.assertEqual(pick_device("cpu", 7000), "cpu")
        self.assertEqual(pick_device("auto", 7000), "cpu")


class IsolatedServerBase(unittest.TestCase):
    factory = None
    device_setting = "cpu"

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.server = server.make_server(
            self.dir, 0, engine_factory=self.factory(),
            device_setting=self.device_setting, isolate=True,
        )
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def _req(self, method, path, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=60)
        data = None
        headers = {}
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        conn.request(method, path, body=data, headers=headers)
        resp = conn.getresponse()
        payload = resp.read()
        conn.close()
        return resp.status, json.loads(payload) if payload else {}

    def _meeting(self, mid):
        d = os.path.join(self.dir, mid)
        os.makedirs(d, exist_ok=True)
        make_meta(d)
        make_wav(os.path.join(d, "mic.wav"))
        make_wav(os.path.join(d, "remote.wav"))
        return d

    def _wait(self, mid, timeout=60):
        deadline = time.time() + timeout
        while time.time() < deadline:
            status, body = self._req("GET", "/jobs/" + mid)
            if status == 200 and body.get("status") in ("done", "error"):
                return body
            time.sleep(0.1)
        self.fail("job %s did not finish" % mid)


class IsolatedDoneTest(IsolatedServerBase):
    factory = OkFactory

    def test_job_runs_in_child_process(self):
        d = self._meeting("mtg_20260101-000010")
        self.assertEqual(self._req("POST", "/jobs", {"id": "mtg_20260101-000010"})[0], 202)
        body = self._wait("mtg_20260101-000010")
        self.assertEqual(body["status"], "done")
        with open(os.path.join(d, "transcript.json"), encoding="utf-8") as f:
            out = json.load(f)
        self.assertEqual([s["text"] for s in out["segments"]], ["from child", "from child"])
        with open(os.path.join(d, "child_pid.txt"), encoding="utf-8") as f:
            child_pid = int(f.read().strip())
        self.assertNotEqual(child_pid, os.getpid())


class IsolatedErrorTest(IsolatedServerBase):
    factory = FailFactory

    def test_child_failure_reports_error(self):
        self._meeting("mtg_20260101-000011")
        self.assertEqual(self._req("POST", "/jobs", {"id": "mtg_20260101-000011"})[0], 202)
        body = self._wait("mtg_20260101-000011")
        self.assertEqual(body["status"], "error")
        self.assertIn("child kaboom", body.get("error", ""))
        self.assertFalse(os.path.exists(os.path.join(self.dir, "mtg_20260101-000011", "transcript.json")))


class IsolatedGpuPinTest(IsolatedServerBase):
    factory = EnvRecordingFactory
    device_setting = "cuda:1"

    def test_child_pinned_to_picked_gpu(self):
        d = self._meeting("mtg_20260101-000012")
        self.assertEqual(self._req("POST", "/jobs", {"id": "mtg_20260101-000012"})[0], 202)
        body = self._wait("mtg_20260101-000012")
        self.assertEqual(body["status"], "done")
        with open(os.path.join(d, "transcript.json"), encoding="utf-8") as f:
            out = json.load(f)
        self.assertEqual(out["device"], "cuda:1")
        with open(os.path.join(d, "env.txt"), encoding="utf-8") as f:
            kv = dict(line.split("=", 1) for line in f.read().splitlines())
        self.assertEqual(kv["device"], "cuda:0")
        self.assertEqual(kv["CUDA_VISIBLE_DEVICES"], "1")
        self.assertEqual(kv["CUDA_DEVICE_ORDER"], "PCI_BUS_ID")


class ChildEnvForTest(unittest.TestCase):
    def test_cuda_one(self):
        env, dev = server.child_env_for("cuda:1")
        self.assertEqual(env, {"CUDA_DEVICE_ORDER": "PCI_BUS_ID", "CUDA_VISIBLE_DEVICES": "1"})
        self.assertEqual(dev, "cuda:0")

    def test_cuda_zero(self):
        env, dev = server.child_env_for("cuda:0")
        self.assertEqual(env, {"CUDA_DEVICE_ORDER": "PCI_BUS_ID", "CUDA_VISIBLE_DEVICES": "0"})
        self.assertEqual(dev, "cuda:0")

    def test_cpu(self):
        env, dev = server.child_env_for("cpu")
        self.assertEqual(env, {"CUDA_VISIBLE_DEVICES": ""})
        self.assertEqual(dev, "cpu")


class DefaultEngineFactoryTest(unittest.TestCase):
    def test_default_factory_is_picklable_without_torch(self):
        factory = server.default_engine_factory("large-v3-turbo", 8, "en")
        restored = pickle.loads(pickle.dumps(factory))
        self.assertIs(restored.func, WhisperXEngine)
        self.assertEqual(restored.keywords["language"], "en")


if __name__ == "__main__":
    unittest.main()
