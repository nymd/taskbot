FROM pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /srv

COPY requirements.txt /srv/requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

COPY app/ /srv/app/

ENV HF_HOME=/cache \
    TORCH_HOME=/cache/torch \
    XDG_CACHE_HOME=/cache \
    HOME=/cache \
    PORT=8772 \
    MEETINGS_DIR=/meetings \
    PYTHONUNBUFFERED=1

CMD ["python", "-m", "app.server"]
