import gc
import logging
import os

log = logging.getLogger("transcriber.engine")


class WhisperXEngine:
    def __init__(self, device: str, model_name: str = "large-v3-turbo", cpu_threads: int = 16, language: str = "en"):
        self.model_name = model_name
        self.language = language
        self.is_cuda = device.startswith("cuda")
        if self.is_cuda:
            # The child pins the job to one GPU via CUDA_VISIBLE_DEVICES, so the
            # engine always runs on the only visible GPU (cuda:0).
            _, _, idx = device.partition(":")
            # whisperx.load_model (faster-whisper) wants "cuda" + device_index=N;
            # load_align_model, align and DiarizationPipeline want the full "cuda:N".
            self.device = "cuda"
            self.device_index = int(idx) if idx else 0
            self.torch_device = "cuda" if not idx else f"cuda:{int(idx)}"
            self.compute_type = "float16"
            self.threads = cpu_threads
        else:
            self.device = "cpu"
            self.device_index = 0
            self.torch_device = "cpu"
            self.compute_type = "int8"
            self.threads = cpu_threads
        self._model = None
        self._align = {}
        self._diar = None

    def _load_model(self):
        if self._model is None:
            import whisperx

            kwargs = {}
            if self.language:
                kwargs["language"] = self.language
            self._model = whisperx.load_model(
                self.model_name,
                self.device,
                compute_type=self.compute_type,
                device_index=self.device_index,
                threads=self.threads,
                **kwargs,
            )
        return self._model

    def transcribe(self, wav: str) -> list[dict]:
        import whisperx

        model = self._load_model()
        audio = whisperx.load_audio(wav)
        out = model.transcribe(audio, batch_size=8)
        segments = out.get("segments", [])
        language = out.get("language")
        if language:
            try:
                if language not in self._align:
                    self._align[language] = whisperx.load_align_model(
                        language_code=language, device=self.torch_device
                    )
                align_model, align_meta = self._align[language]
                aligned = whisperx.align(
                    segments, align_model, align_meta, audio, self.torch_device,
                    return_char_alignments=False,
                )
                segments = aligned.get("segments", segments)
            except Exception as e:
                log.warning("alignment failed, keeping segment-level times: %s", e)
        return segments

    def _load_diar(self):
        if self._diar is None:
            from whisperx.diarize import DiarizationPipeline

            token = os.environ.get("HF_TOKEN", "")
            if not token:
                raise RuntimeError("HF_TOKEN is not set")
            try:
                import torch

                dev = torch.device(self.torch_device)
            except ImportError:
                dev = self.torch_device
            self._diar = DiarizationPipeline(use_auth_token=token, device=dev)
        return self._diar

    def diarize(self, wav: str) -> tuple[list[dict], dict[str, list[float]]]:
        import whisperx

        pipe = self._load_diar()
        audio = whisperx.load_audio(wav)
        df, embeddings = pipe(audio, return_embeddings=True)
        turns = [
            {"start": float(row.start), "end": float(row.end), "speaker": str(row.speaker)}
            for row in df.itertuples()
        ]
        emb = {str(spk): [float(x) for x in vec] for spk, vec in (embeddings or {}).items()}
        return turns, emb

    def close(self) -> None:
        self._model = None
        self._align = {}
        self._diar = None
        gc.collect()
        if self.is_cuda:
            import torch

            with torch.cuda.device(self.device_index):
                torch.cuda.empty_cache()
