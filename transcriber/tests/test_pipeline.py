import json
import os
import tempfile
import unittest

from app import pipeline


def make_wav(path, size=100):
    with open(path, "wb") as f:
        f.write(b"\x00" * size)


def make_meta(dirpath, *, started=1000000, ended=2000000, mic_started=None, remote_started=None):
    meta = {
        "id": os.path.basename(dirpath),
        "app": "zoom",
        "trigger": "auto",
        "startedAt": started,
        "endedAt": ended,
        "mic": {"file": "mic.wav", "node": "in"},
        "remote": {"file": "remote.wav", "node": "out"},
    }
    if mic_started is not None:
        meta["mic"]["startedAt"] = mic_started
    if remote_started is not None:
        meta["remote"]["startedAt"] = remote_started
    with open(os.path.join(dirpath, "meta.json"), "w") as f:
        json.dump(meta, f)


class FakeEngine:
    def __init__(self, mic=None, remote=None, turns=None, embeddings=None):
        self.mic = mic or []
        self.remote = remote or []
        self.turns = turns if turns is not None else []
        self.embeddings = embeddings or {}
        self.diarize_called = False
        self.closed = False

    def transcribe(self, wav):
        if os.path.basename(wav) == "mic.wav":
            return [dict(s) for s in self.mic]
        return [dict(s) for s in self.remote]

    def diarize(self, wav):
        self.diarize_called = True
        return [dict(t) for t in self.turns], {k: list(v) for k, v in self.embeddings.items()}

    def close(self):
        self.closed = True


class PipelineTest(unittest.TestCase):
    def _dir(self):
        d = tempfile.mkdtemp()
        return d

    def test_mic_me_and_word_split(self):
        d = self._dir()
        make_meta(d)
        make_wav(os.path.join(d, "mic.wav"))
        make_wav(os.path.join(d, "remote.wav"))
        eng = FakeEngine(
            mic=[{"start": 1.0, "end": 2.0, "text": "hi"}],
            remote=[{"start": 0.0, "end": 2.0, "text": "a b",
                     "words": [{"start": 0.0, "end": 1.0, "word": "a"},
                               {"start": 1.0, "end": 2.0, "word": "b"}]}],
            turns=[{"start": 0.0, "end": 1.0, "speaker": "SPEAKER_01"},
                   {"start": 1.0, "end": 2.0, "speaker": "SPEAKER_00"}],
            embeddings={"SPEAKER_01": [1.0, 0.0], "SPEAKER_00": [0.0, 1.0]},
        )
        out = pipeline.run(d, eng, {"model": "m", "device": "cpu"})
        remote = [s for s in out["segments"] if s["stream"] == "remote"]
        self.assertEqual(len(remote), 2)
        self.assertEqual(remote[0]["speaker"], "S1")
        self.assertEqual(remote[0]["text"], "a")
        self.assertEqual(remote[1]["speaker"], "S2")
        self.assertEqual(remote[1]["text"], "b")
        mic = [s for s in out["segments"] if s["stream"] == "mic"]
        self.assertEqual(mic[0]["speaker"], "me")

    def test_offsets(self):
        d = self._dir()
        make_meta(d, started=1000000, remote_started=1000500)
        make_wav(os.path.join(d, "remote.wav"))
        eng = FakeEngine(
            remote=[{"start": 0.0, "end": 1.0, "text": "x"}],
            turns=[{"start": 0.0, "end": 1.0, "speaker": "SPEAKER_00"}],
            embeddings={"SPEAKER_00": [1.0]},
        )
        out = pipeline.run(d, eng, {"model": "m", "device": "cpu"})
        seg = [s for s in out["segments"] if s["stream"] == "remote"][0]
        self.assertAlmostEqual(seg["start"], 0.5)
        self.assertAlmostEqual(seg["end"], 1.5)

    def test_no_words_largest_overlap_then_nearest(self):
        d = self._dir()
        make_meta(d)
        make_wav(os.path.join(d, "remote.wav"))
        eng = FakeEngine(
            remote=[{"start": 1.0, "end": 3.0, "text": "ov"},
                    {"start": 10.0, "end": 12.0, "text": "near"}],
            turns=[{"start": 0.0, "end": 5.0, "speaker": "SPEAKER_00"},
                   {"start": 20.0, "end": 25.0, "speaker": "SPEAKER_01"}],
            embeddings={"SPEAKER_00": [1.0], "SPEAKER_01": [1.0]},
        )
        out = pipeline.run(d, eng, {"model": "m", "device": "cpu"})
        by_text = {s["text"]: s["speaker"] for s in out["segments"]}
        self.assertEqual(by_text["ov"], "S1")
        self.assertEqual(by_text["near"], "S1")

    def test_no_turns_one_speaker(self):
        d = self._dir()
        make_meta(d)
        make_wav(os.path.join(d, "remote.wav"))
        eng = FakeEngine(remote=[{"start": 0.0, "end": 2.0, "text": "solo"}], turns=[])
        out = pipeline.run(d, eng, {"model": "m", "device": "cpu"})
        self.assertEqual(out["segments"][0]["speaker"], "S1")
        self.assertEqual(set(out["speakers"]), {"S1"})

    def test_embedding_norm_and_seconds(self):
        d = self._dir()
        make_meta(d)
        make_wav(os.path.join(d, "remote.wav"))
        eng = FakeEngine(
            remote=[{"start": 0.0, "end": 2.0, "text": "a"},
                    {"start": 3.0, "end": 5.0, "text": "b"}],
            turns=[{"start": 0.0, "end": 5.0, "speaker": "SPEAKER_00"}],
            embeddings={"SPEAKER_00": [3.0, 4.0]},
        )
        out = pipeline.run(d, eng, {"model": "m", "device": "cpu"})
        emb = out["speakers"]["S1"]["embedding"]
        norm = sum(x * x for x in emb) ** 0.5
        self.assertAlmostEqual(norm, 1.0, places=6)
        self.assertAlmostEqual(out["speakers"]["S1"]["seconds"], 5.0)

    def test_seconds_from_turns_not_segments(self):
        d = self._dir()
        make_meta(d)
        make_wav(os.path.join(d, "remote.wav"))
        eng = FakeEngine(
            remote=[{"start": 0.0, "end": 1.0, "text": "a"}],
            turns=[{"start": 0.0, "end": 4.0, "speaker": "SPEAKER_00"},
                   {"start": 5.0, "end": 8.0, "speaker": "SPEAKER_00"}],
            embeddings={"SPEAKER_00": [1.0]},
        )
        out = pipeline.run(d, eng, {"model": "m", "device": "cpu"})
        self.assertAlmostEqual(out["speakers"]["S1"]["seconds"], 7.0)

    def test_empty_text_speaker_dropped_before_labeling(self):
        d = self._dir()
        make_meta(d)
        make_wav(os.path.join(d, "remote.wav"))
        eng = FakeEngine(
            remote=[{"start": 0.0, "end": 1.0, "text": "   "},
                    {"start": 2.0, "end": 3.0, "text": "real"}],
            turns=[{"start": 0.0, "end": 1.0, "speaker": "SPEAKER_01"},
                   {"start": 2.0, "end": 3.0, "speaker": "SPEAKER_00"}],
            embeddings={"SPEAKER_01": [1.0, 0.0], "SPEAKER_00": [0.0, 2.0]},
        )
        out = pipeline.run(d, eng, {"model": "m", "device": "cpu"})
        self.assertEqual(set(out["speakers"]), {"S1"})
        self.assertNotIn("S2", out["speakers"])
        remote = [s for s in out["segments"] if s["stream"] == "remote"]
        self.assertEqual(len(remote), 1)
        self.assertEqual(remote[0]["speaker"], "S1")
        self.assertEqual(remote[0]["text"], "real")
        emb = out["speakers"]["S1"]["embedding"]
        self.assertAlmostEqual(emb[0], 0.0, places=6)
        self.assertAlmostEqual(emb[1], 1.0, places=6)

    def test_missing_remote(self):
        d = self._dir()
        make_meta(d)
        make_wav(os.path.join(d, "mic.wav"))
        eng = FakeEngine(mic=[{"start": 1.0, "end": 2.0, "text": "hi"}],
                         remote=[{"start": 0.0, "end": 1.0, "text": "no"}])
        out = pipeline.run(d, eng, {"model": "m", "device": "cpu"})
        self.assertFalse(eng.diarize_called)
        self.assertEqual(out["speakers"], {})
        self.assertTrue(all(s["stream"] == "mic" for s in out["segments"]))

    def test_sorted_and_keys(self):
        d = self._dir()
        make_meta(d)
        make_wav(os.path.join(d, "mic.wav"))
        make_wav(os.path.join(d, "remote.wav"))
        eng = FakeEngine(
            mic=[{"start": 5.0, "end": 6.0, "text": "late"}],
            remote=[{"start": 1.0, "end": 2.0, "text": "early"}],
            turns=[{"start": 1.0, "end": 2.0, "speaker": "SPEAKER_00"}],
            embeddings={"SPEAKER_00": [1.0]},
        )
        out = pipeline.run(d, eng, {"model": "m", "device": "cpu"})
        self.assertEqual(set(out.keys()), {"id", "model", "device", "durationSec", "segments", "speakers"})
        starts = [s["start"] for s in out["segments"]]
        self.assertEqual(starts, sorted(starts))
        for s in out["segments"]:
            self.assertEqual(set(s.keys()), {"stream", "speaker", "start", "end", "text"})

    def test_assign_speakers_no_turns(self):
        res = pipeline.assign_speakers([{"start": 0.0, "end": 1.0, "text": "x"}], [])
        self.assertEqual(res[0]["speaker"], "SPEAKER_00")

    def _assign(self, seg, turns):
        return pipeline.assign_speakers([seg], turns)

    def test_untimed_word_joins_prev_run(self):
        turns = [{"start": 0.0, "end": 2.0, "speaker": "SPEAKER_00"}]
        seg = {"start": 1.0, "end": 1.8, "text": "We have 5 days",
               "words": [{"word": "We", "start": 1.0, "end": 1.2},
                         {"word": "have"},
                         {"word": "5", "start": None},
                         {"word": "days", "start": 1.5, "end": 1.8}]}
        res = self._assign(seg, turns)
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]["text"], "We have 5 days")
        self.assertEqual(res[0]["start"], 1.0)
        self.assertEqual(res[0]["end"], 1.8)
        self.assertEqual(res[0]["speaker"], "SPEAKER_00")
        seg2 = {"start": 1.0, "end": 1.8, "text": "We have 5 days",
                "words": [{"word": "We", "start": 1.0, "end": 1.2},
                          {"word": "have", "score": 0.9},
                          {"word": "5", "score": None},
                          {"word": "days", "start": 1.5, "end": 1.8}]}
        res2 = self._assign(seg2, turns)
        self.assertEqual(len(res2), 1)
        self.assertEqual(res2[0]["text"], "We have 5 days")
        self.assertEqual(res2[0]["start"], 1.0)
        self.assertEqual(res2[0]["end"], 1.8)

    def test_untimed_first_word_joins_next_run(self):
        turns = [{"start": 1.0, "end": 1.8, "speaker": "SPEAKER_00"}]
        seg = {"start": 1.0, "end": 1.8, "text": "5 days",
               "words": [{"word": "5"},
                         {"word": "days", "start": 1.5, "end": 1.8}]}
        res = self._assign(seg, turns)
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]["text"], "5 days")
        self.assertEqual(res[0]["start"], 1.5)
        self.assertEqual(res[0]["end"], 1.8)
        self.assertEqual(res[0]["speaker"], "SPEAKER_00")

    def test_only_untimed_words_falls_back_to_segment(self):
        turns = [{"start": 0.0, "end": 2.0, "speaker": "SPEAKER_01"},
                 {"start": 5.0, "end": 9.0, "speaker": "SPEAKER_00"}]
        seg = {"start": 5.0, "end": 7.0, "text": "5 2026",
               "words": [{"word": "5"}, {"word": "2026"}]}
        res = self._assign(seg, turns)
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0], dict(seg, speaker="SPEAKER_00"))

    def test_untimed_word_between_speakers_stays_with_preceding(self):
        turns = [{"start": 0.0, "end": 1.0, "speaker": "SPEAKER_00"},
                 {"start": 2.0, "end": 3.0, "speaker": "SPEAKER_01"}]
        seg = {"start": 0.0, "end": 3.0, "text": "a 5 b",
               "words": [{"word": "a", "start": 0.0, "end": 0.5},
                         {"word": "5"},
                         {"word": "b", "start": 2.0, "end": 2.5}]}
        res = self._assign(seg, turns)
        self.assertEqual(len(res), 2)
        self.assertEqual(res[0]["speaker"], "SPEAKER_00")
        self.assertEqual(res[0]["text"], "a 5")
        self.assertEqual(res[1]["speaker"], "SPEAKER_01")
        self.assertEqual(res[1]["text"], "b")

    def test_nan_embedding_empty_and_json_stays_valid(self):
        d = self._dir()
        make_meta(d)
        make_wav(os.path.join(d, "remote.wav"))
        eng = FakeEngine(
            remote=[{"start": 0.0, "end": 2.0, "text": "a"}],
            turns=[{"start": 0.0, "end": 2.0, "speaker": "SPEAKER_00"}],
            embeddings={"SPEAKER_00": [float("nan"), 1.0]},
        )
        out = pipeline.run(d, eng, {"model": "m", "device": "cpu"})
        self.assertEqual(out["speakers"]["S1"]["embedding"], [])
        p = os.path.join(d, "transcript.json")
        pipeline.write_atomic(p, out)
        with open(p, encoding="utf-8") as f:
            self.assertEqual(json.load(f)["speakers"]["S1"]["embedding"], [])
        self.assertEqual(pipeline._normalize([float("nan")]), [])
        self.assertEqual(pipeline._normalize([float("inf")]), [])

    def test_write_atomic(self):
        d = self._dir()
        p = os.path.join(d, "out.json")
        pipeline.write_atomic(p, {"a": 1})
        with open(p) as f:
            self.assertEqual(json.load(f), {"a": 1})
        self.assertFalse(os.path.exists(p + ".tmp"))


if __name__ == "__main__":
    unittest.main()
