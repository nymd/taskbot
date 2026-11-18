import os


class OkEngine:
    def transcribe(self, wav):
        with open(os.path.join(os.path.dirname(wav), "child_pid.txt"), "w") as f:
            f.write(str(os.getpid()))
        return [{"start": 0.0, "end": 1.0, "text": "from child"}]

    def diarize(self, wav):
        return [{"start": 0.0, "end": 1.0, "speaker": "SPEAKER_00"}], {"SPEAKER_00": [1.0, 0.0]}

    def close(self):
        pass


class OkFactory:
    def __call__(self, device):
        return OkEngine()


class FailEngine:
    def transcribe(self, wav):
        raise RuntimeError("child kaboom")

    def diarize(self, wav):
        return [], {}

    def close(self):
        pass


class FailFactory:
    def __call__(self, device):
        return FailEngine()


class EnvRecordingEngine:
    def __init__(self, device):
        self.device = device

    def transcribe(self, wav):
        side = os.path.join(os.path.dirname(wav), "env.txt")
        with open(side, "w") as f:
            f.write("device=%s\n" % self.device)
            f.write("CUDA_VISIBLE_DEVICES=%s\n" % os.environ.get("CUDA_VISIBLE_DEVICES", "<unset>"))
            f.write("CUDA_DEVICE_ORDER=%s\n" % os.environ.get("CUDA_DEVICE_ORDER", "<unset>"))
        return [{"start": 0.0, "end": 1.0, "text": "env"}]

    def diarize(self, wav):
        return [{"start": 0.0, "end": 1.0, "speaker": "SPEAKER_00"}], {"SPEAKER_00": [1.0, 0.0]}

    def close(self):
        pass


class EnvRecordingFactory:
    def __call__(self, device):
        return EnvRecordingEngine(device)
