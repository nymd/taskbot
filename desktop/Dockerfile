# Build: npm run desktop:build (docker build -t grokbot-desktop:latest desktop)
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    HOME=/root \
    RESOLUTION=1280x800x24

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      xvfb \
      x11vnc \
      xdotool \
      imagemagick \
      xfce4 \
      xfce4-terminal \
      xfdesktop4 \
      xfwm4 \
      dbus-x11 \
      at-spi2-core \
      tini \
      python3 \
      curl \
      wget \
      ca-certificates \
      gnupg \
      fonts-noto-core \
      fonts-noto-color-emoji \
      fonts-noto-cjk \
      fonts-liberation \
      procps \
      psmisc \
      coreutils \
      less \
      nano \
      git \
      jq \
      unzip \
      zip \
      file \
      xclip \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg \
 && echo 'deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] http://dl.google.com/linux/chrome/deb/ stable main' > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends google-chrome-stable \
 && rm -rf /var/lib/apt/lists/*

COPY agent.py entrypoint.sh /opt/grokbot/
RUN chmod +x /opt/grokbot/entrypoint.sh

WORKDIR /root

EXPOSE 7400 5900 5901 5902 5903

ENTRYPOINT ["/usr/bin/tini", "--", "/opt/grokbot/entrypoint.sh"]
