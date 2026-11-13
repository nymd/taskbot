#!/bin/sh
set -eu

if [ -z "${VNC_PASSWORD:-}" ]; then
  echo "entrypoint: VNC_PASSWORD is required (8 characters)" >&2
  exit 2
fi

mkdir -p /etc/grokbot /root/grokbot/profiles /root/grokbot/files
x11vnc -storepasswd "$VNC_PASSWORD" /etc/grokbot/vncpasswd >/dev/null
chmod 600 /etc/grokbot/vncpasswd

[ -f /opt/grokbot/stealth.py ] && (while true; do python3 /opt/grokbot/stealth.py >>/tmp/stealth.log 2>&1; sleep 2; done) &

exec python3 /opt/grokbot/agent.py
