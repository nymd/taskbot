"""Spawn pw-record for the mic and the sink monitor, and fix WAV headers."""

from __future__ import annotations

import signal
import struct
import subprocess
import time
from pathlib import Path

SAMPLE_RATE = "16000"
CHANNELS = "1"
FMT = "s16"
SINK_PROP = '{ "stream.capture.sink": true }'
WAV_HEADER_SIZE = 44


def mic_cmd(node: str | None, path: Path) -> list[str]:
    cmd = ["pw-record", "--rate", SAMPLE_RATE, "--channels", CHANNELS, "--format", FMT]
    if node:
        cmd += ["--target", node]
    cmd.append(str(path))
    return cmd


def remote_cmd(node: str | None, path: Path) -> list[str]:
    cmd = [
        "pw-record",
        "--rate",
        SAMPLE_RATE,
        "--channels",
        CHANNELS,
        "--format",
        FMT,
        "-P",
        SINK_PROP,
    ]
    if node:
        cmd += ["--target", node]
    cmd.append(str(path))
    return cmd


def fix_wav_header(path: Path) -> bool:
    """Rewrite the RIFF and data chunk sizes of a canonical 44-byte WAV header."""
    p = Path(path)
    try:
        size = p.stat().st_size
    except OSError:
        return False
    if size < WAV_HEADER_SIZE:
        return False
    riff_size = (size - 8) & 0xFFFFFFFF
    data_size = (size - WAV_HEADER_SIZE) & 0xFFFFFFFF
    try:
        with p.open("r+b") as fh:
            if fh.read(4) != b"RIFF":
                return False
            fh.seek(4)
            old_riff = struct.unpack("<I", fh.read(4))[0]
            fh.seek(40)
            old_data = struct.unpack("<I", fh.read(4))[0]
            if old_riff == riff_size and old_data == data_size:
                return False
            fh.seek(4)
            fh.write(struct.pack("<I", riff_size))
            fh.seek(40)
            fh.write(struct.pack("<I", data_size))
    except OSError:
        return False
    return True


class Recording:
    """Two pw-record processes writing mic.wav and remote.wav."""

    def __init__(
        self,
        dir: Path,
        mic_node: str | None,
        sink_node: str | None,
        spawn=subprocess.Popen,
        clock=time.time,
    ) -> None:
        self.dir = Path(dir)
        self.mic_node = mic_node
        self.sink_node = sink_node
        self._spawn = spawn
        self._clock = clock
        self._procs: list[object] = []
        self.mic_started_at: int | None = None
        self.remote_started_at: int | None = None

    def start(self) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        self.mic_started_at = int(self._clock() * 1000)
        self._procs.append(self._spawn(mic_cmd(self.mic_node, self.dir / "mic.wav")))
        self.remote_started_at = int(self._clock() * 1000)
        self._procs.append(self._spawn(remote_cmd(self.sink_node, self.dir / "remote.wav")))

    def stop(self, timeout: float = 5.0) -> None:
        procs, self._procs = self._procs, []
        for proc in procs:
            try:
                proc.send_signal(signal.SIGINT)
            except Exception:
                pass
        deadline = time.monotonic() + max(0.0, timeout)
        for proc in procs:
            try:
                proc.wait(timeout=max(0.0, deadline - time.monotonic()))
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
                try:
                    proc.wait(timeout=1.0)
                except Exception:
                    pass

    def running(self) -> bool:
        return bool(self._procs)
