#!/bin/bash
set -euo pipefail
umask 077
mode="$1"
case "$mode" in
  app) template=/etc/frp/frpc.toml; binary=/usr/local/bin/frpc ;;
  edge) template=/etc/frp/wxbnb/visitor.toml; binary=/opt/frp/0.71.0/frpc ;;
  *) exit 2 ;;
esac
test -x "$binary"
test -r "$template"
dir=/etc/frp/xparse
if [ -e "$dir/frpc.toml" ]; then
  echo 'XParse config already exists; refusing to replace it.' >&2
  exit 1
fi
install -d -m 700 "$dir"
tmp=$(mktemp --suffix=.toml)
trap 'rm -f "$tmp"' EXIT
grep -E '^auth\.(method|token)[[:space:]]*=' "$template" >"$tmp"
grep -q '^auth.token[[:space:]]*=' "$tmp"
cat >>"$tmp" <<'EOF'
serverAddr = "fwq.awacat.cc"
serverPort = 7000
transport.tls.enable = true
loginFailExit = false
EOF
if [ "$mode" = app ]; then
  cat >>"$tmp" <<'EOF'
transport.protocol = "kcp"
transport.dialServerTimeout = 20

[[proxies]]
name = "xparse-web"
type = "stcp"
localIP = "127.0.0.1"
localPort = 18090
EOF
else
  cat >>"$tmp" <<'EOF'

[[visitors]]
name = "xparse-web-visitor"
type = "stcp"
serverName = "xparse-web"
bindAddr = "127.0.0.1"
bindPort = 18992
EOF
fi
IFS= read -r secret
[[ "$secret" =~ ^[a-f0-9]{64}$ ]]
printf 'secretKey = "%s"\n' "$secret" >>"$tmp"
"$binary" verify -c "$tmp"
install -m 600 "$tmp" "$dir/frpc.toml"
sed "s|@FRPC_BIN@|$binary|" "$(dirname "$0")/frpc-xparse.service" >"$tmp"
install -m 644 "$tmp" /etc/systemd/system/frpc-xparse.service
systemctl daemon-reload
systemctl enable --now frpc-xparse
