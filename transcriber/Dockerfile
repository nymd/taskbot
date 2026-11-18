# syntax=docker/dockerfile:1
FROM pytorch/pytorch:2.8.0-cuda12.8-cudnn9-runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /srv

COPY requirements.txt /srv/requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

RUN python - <<'EOF'
import sys

import ctranslate2
import torch

print("torch:", torch.__version__)
print("ctranslate2:", ctranslate2.__version__)
print("cudnn:", torch.backends.cudnn.version())

ct = tuple(int(p) for p in ctranslate2.__version__.split(".")[:2])
cudnn_major = (torch.backends.cudnn.version() or 0) // 10000

if ct < (4, 5) and cudnn_major == 9:
    sys.exit(
        "ctranslate2 %s needs cuDNN 8 but this image ships cuDNN %s (torch %s); "
        "the first GPU job would fail with libcudnn_ops_infer.so.8 missing. "
        "Install ctranslate2>=4.5."
        % (ctranslate2.__version__, torch.backends.cudnn.version(), torch.__version__)
    )
EOF

COPY app/ /srv/app/

# torch>=2.6 refuses pyannote's checkpoints (omegaconf objects) under weights_only; they are the official Hugging Face models.
ENV TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD=1 \
    HF_HOME=/cache \
    TORCH_HOME=/cache/torch \
    XDG_CACHE_HOME=/cache \
    HOME=/cache \
    PORT=8772 \
    MEETINGS_DIR=/meetings \
    PYTHONUNBUFFERED=1

CMD ["python", "-m", "app.server"]
