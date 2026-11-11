#!/usr/bin/env bash
# Firewall for grokbot's Docker desktops (bridge interface gb-desktops), managed by ufw so it
# survives reboots. Desktops keep internet access; they can no longer open connections to this
# host or to private networks (LAN, other Docker networks, Tailscale CGNAT, link-local).
# Connections from the server into the desktops are unaffected. Safe to run more than once.
#   sudo bash local/setup-firewall.sh
set -euo pipefail

IFACE=gb-desktops
PRIVATE=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,169.254.0.0/16
AFTER=/etc/ufw/after.rules
MARK='# grokbot desktops'

[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
command -v ufw >/dev/null || { echo "ufw is not installed" >&2; exit 1; }
ufw status | grep -q '^Status: active' || { echo "ufw is not active; enable it first (ufw enable)" >&2; exit 1; }

# 1. Desktops -> this host: deny new inbound connections on the bridge (replies still pass).
if ufw status | grep -qE "Anywhere( \(v6\))? on $IFACE +DENY IN"; then
  echo "host rule: already present"
elif ufw status numbered | grep -q '^\[ *1\]'; then
  ufw insert 1 deny in on "$IFACE"
else
  ufw deny in on "$IFACE"
fi

# 2. Desktops -> private networks: Docker forwards this traffic past ufw, so the rule goes into
#    Docker's DOCKER-USER chain, declared in after.rules so ufw restores it on every load.
if grep -qF "$MARK" "$AFTER"; then
  echo "DOCKER-USER rule: already present in $AFTER"
else
  cp -a "$AFTER" "$AFTER.bak-$(date +%Y%m%d-%H%M%S)"
  cat >> "$AFTER" <<EOF

$MARK (start)
*filter
:DOCKER-USER - [0:0]
-A DOCKER-USER -i $IFACE -d $PRIVATE -m conntrack --ctstate NEW -j DROP
-A DOCKER-USER -j RETURN
COMMIT
$MARK (end)
EOF
  echo "DOCKER-USER rule: added to $AFTER"
fi

ufw reload

# 3. Check from a running desktop, if there is one.
c=$(docker ps --filter name=grokbot-desktop- --format '{{.Names}}' | head -1 || true)
if [ -n "$c" ]; then
  host_ip=$(ip -4 -o addr show "$IFACE" | awk '{print $4}' | cut -d/ -f1)
  lan_gw=$(ip route show default | awk '{print $3; exit}')
  probe() { docker exec "$c" curl -s -o /dev/null -m 4 -w '%{http_code}' "$1" 2>/dev/null || true; }
  r_host=$(probe "http://$host_ip:8770/")
  r_lan=$(probe "http://$lan_gw/")
  r_web=$(probe "https://example.com/")
  echo "from $c: host $host_ip:8770 -> ${r_host:-000} (want 000), LAN gateway $lan_gw -> ${r_lan:-000} (want 000), example.com -> ${r_web:-000} (want 200)"
else
  echo "no desktop container running; skipped the check"
fi
