import json
import math
import os
from typing import Protocol


class Engine(Protocol):
    def transcribe(self, wav: str) -> list[dict]: ...

    def diarize(self, wav: str) -> tuple[list[dict], dict[str, list[float]]]: ...

    def close(self) -> None: ...


def _readable_wav(path: str) -> bool:
    try:
        return os.path.getsize(path) > 44
    except OSError:
        return False


def _overlap(a_start: float, a_end: float, b_start: float, b_end: float) -> float:
    return max(0.0, min(a_end, b_end) - max(a_start, b_start))


def _gap(a_start: float, a_end: float, b_start: float, b_end: float) -> float:
    return max(0.0, max(b_start - a_end, a_start - b_end))


def _best_turn(start: float, end: float, turns: list[dict]) -> str:
    best_spk = None
    best_ov = -1.0
    for t in turns:
        ov = _overlap(start, end, t["start"], t["end"])
        if ov > best_ov:
            best_ov = ov
            best_spk = t["speaker"]
    if best_ov > 0:
        return best_spk
    best_spk = None
    best_gap = None
    for t in turns:
        g = _gap(start, end, t["start"], t["end"])
        if best_gap is None or g < best_gap:
            best_gap = g
            best_spk = t["speaker"]
    return best_spk


def _timed(w: dict) -> bool:
    s = w.get("start")
    e = w.get("end")
    return isinstance(s, (int, float)) and not isinstance(s, bool) and isinstance(e, (int, float)) and not isinstance(e, bool)


def assign_speakers(segments: list[dict], turns: list[dict]) -> list[dict]:
    if not turns:
        return [dict(seg, speaker="SPEAKER_00") for seg in segments]
    out: list[dict] = []
    for seg in segments:
        words = seg.get("words")
        if words and any(_timed(w) for w in words):
            runs: list[tuple[str | None, list[dict]]] = []
            for w in words:
                if _timed(w):
                    spk = _best_turn(w["start"], w["end"], turns)
                    if runs and runs[-1][0] == spk:
                        runs[-1][1].append(w)
                    else:
                        runs.append((spk, [w]))
                elif runs:
                    runs[-1][1].append(w)
                else:
                    runs.append((None, [w]))
            while runs and runs[0][0] is None:
                _, ws = runs.pop(0)
                nxt = runs[0]
                runs[0] = (nxt[0], ws + nxt[1])
            for spk, ws in runs:
                timed = [w for w in ws if _timed(w)]
                if timed:
                    start, end = timed[0]["start"], timed[-1]["end"]
                else:
                    start, end = seg["start"], seg["end"]
                out.append({
                    "start": start,
                    "end": end,
                    "text": " ".join(w["word"] for w in ws),
                    "speaker": spk,
                })
        else:
            spk = _best_turn(seg["start"], seg["end"], turns)
            out.append(dict(seg, speaker=spk))
    return out


def _normalize(vec: list[float]) -> list[float]:
    values = [float(x) for x in vec]
    if not all(math.isfinite(v) for v in values):
        return []
    norm = math.sqrt(sum(v * v for v in values))
    if norm == 0:
        return []
    return [v / norm for v in values]


def write_atomic(path: str, obj: dict) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, allow_nan=False)
    os.replace(tmp, path)


def run(meeting_dir: str, engine: Engine, info: dict) -> dict:
    with open(os.path.join(meeting_dir, "meta.json"), encoding="utf-8") as f:
        meta = json.load(f)

    base = meta["startedAt"]
    mic = meta.get("mic") or {}
    remote = meta.get("remote") or {}
    mic_off = (mic["startedAt"] - base) / 1000 if mic.get("startedAt") is not None else 0
    remote_off = (remote["startedAt"] - base) / 1000 if remote.get("startedAt") is not None else 0

    segments: list[dict] = []

    mic_file = mic.get("file") or "mic.wav"
    mic_path = os.path.join(meeting_dir, mic_file)
    if _readable_wav(mic_path):
        for seg in engine.transcribe(mic_path):
            segments.append({
                "stream": "mic",
                "speaker": "me",
                "start": seg["start"] + mic_off,
                "end": seg["end"] + mic_off,
                "text": (seg.get("text") or "").strip(),
            })

    speakers: dict[str, dict] = {}
    remote_file = remote.get("file") or "remote.wav"
    remote_path = os.path.join(meeting_dir, remote_file)
    if _readable_wav(remote_path):
        rsegs = engine.transcribe(remote_path)
        turns, embeddings = engine.diarize(remote_path)
        assigned = assign_speakers(rsegs, turns)
        assigned = [dict(seg, text=(seg.get("text") or "").strip()) for seg in assigned]
        assigned = [seg for seg in assigned if seg["text"]]

        first_start: dict[str, float] = {}
        for seg in assigned:
            spk = seg["speaker"]
            if spk not in first_start or seg["start"] < first_start[spk]:
                first_start[spk] = seg["start"]
        order = sorted(first_start, key=lambda s: first_start[s])
        label = {raw: f"S{i + 1}" for i, raw in enumerate(order)}

        turn_seconds: dict[str, float] = {}
        for t in turns:
            spk = t["speaker"]
            turn_seconds[spk] = turn_seconds.get(spk, 0.0) + (t["end"] - t["start"])

        for seg in assigned:
            raw = seg["speaker"]
            lab = label[raw]
            segments.append({
                "stream": "remote",
                "speaker": lab,
                "start": seg["start"] + remote_off,
                "end": seg["end"] + remote_off,
                "text": seg["text"],
            })

        for raw, lab in label.items():
            speakers[lab] = {
                "seconds": round(turn_seconds.get(raw, 0.0), 2),
                "embedding": _normalize(embeddings.get(raw, [])),
            }

    segments = [s for s in segments if s["text"]]
    for s in segments:
        s["start"] = round(s["start"], 2)
        s["end"] = round(s["end"], 2)
    segments.sort(key=lambda s: s["start"])

    duration = (meta["endedAt"] - base) / 1000 if meta.get("endedAt") is not None else 0.0

    return {
        "id": meta["id"],
        "model": info.get("model"),
        "device": info.get("device"),
        "durationSec": round(duration, 2),
        "segments": segments,
        "speakers": speakers,
    }
