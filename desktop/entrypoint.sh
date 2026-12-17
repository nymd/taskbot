#!/bin/sh
set -eu

if [ -z "${VNC_PASSWORD:-}" ]; then
  echo "entrypoint: VNC_PASSWORD is required (8 characters)" >&2
  exit 2
fi

mkdir -p /etc/taskbot /root/taskbot/profiles /root/taskbot/files
x11vnc -storepasswd "$VNC_PASSWORD" /etc/taskbot/vncpasswd >/dev/null
chmod 600 /etc/taskbot/vncpasswd

[ -f /opt/taskbot/stealth.py ] && (while true; do python3 /opt/taskbot/stealth.py >>/tmp/stealth.log 2>&1; sleep 2; done) &

exec python3 /opt/taskbot/agent.py
