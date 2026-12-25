#!/usr/bin/env bash
# 28° 活水泳训 · 营销 AI 桥 + 独立 SSH 反向隧道（Mac mini 本机安装脚本，幂等）
#
# 作用：
#   1) 将 deploy/marketing-ai-bridge/marketing-ai-bridge.mjs 安装到 ~/Library/Application Support/hermes-marketing-ai/bin/
#   2) 写入并加载 launchd 服务 local.hermes-marketing-ai.bridge（127.0.0.1:18883）与 local.hermes-marketing-ai.tunnel
#      （ssh -R 127.0.0.1:18883:127.0.0.1:18883 root@43.161.232.24，复用既有 ~/.ssh/cq_deploy，独立于抖音桥 18881 / CRM 18876）
#   3) 不修改任何远端 env / nginx / 数据库；绝不写入或打印任何 API Key（密钥运行时从 macOS 钥匙串服务 opencode-go 读取）
#
# 用法：bash operations-console/deploy/marketing-ai-bridge/install-mac-bridge.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SUPPORT="$HOME/Library/Application Support/hermes-marketing-ai"
BIN="$SUPPORT/bin"
LOGS="$SUPPORT/logs"
AGENTS="$HOME/Library/LaunchAgents"
NODE_BIN="${NODE_BIN:-/opt/homebrew/bin/node}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/cq_deploy}"
GATEWAY_HOST="${GATEWAY_HOST:-root@43.161.232.24}"
BRIDGE_PORT="${MARKETING_AI_BRIDGE_PORT:-18883}"
LABEL_BRIDGE="local.hermes-marketing-ai.bridge"
LABEL_TUNNEL="local.hermes-marketing-ai.tunnel"

umask 077
mkdir -p "$BIN" "$LOGS" "$AGENTS"
cp "$HERE/marketing-ai-bridge.mjs" "$HERE/extract-douyin-transcript.py" "$BIN/"
chmod 700 "$BIN/marketing-ai-bridge.mjs" "$BIN/extract-douyin-transcript.py"

cat > "$BIN/marketing-ai-tunnel.sh" <<EOF
#!/bin/sh
# Reverse SSH tunnel for the Marketing AI bridge.
# Tencent gateway 127.0.0.1:${BRIDGE_PORT} -> Mac mini bridge 127.0.0.1:${BRIDGE_PORT} (loopback only, no new public port).
# Managed by launchd label ${LABEL_TUNNEL}. Independent of Douyin tunnel (18881) and CRM tunnel (18876).
set -eu
umask 077
exec /usr/bin/ssh -N -T \\
  -o BatchMode=yes \\
  -o IdentitiesOnly=yes \\
  -o IdentityFile=${SSH_KEY} \\
  -o StrictHostKeyChecking=yes \\
  -o UserKnownHostsFile=${HOME}/.ssh/known_hosts \\
  -o ExitOnForwardFailure=yes \\
  -o ServerAliveInterval=15 \\
  -o ServerAliveCountMax=3 \\
  -o TCPKeepAlive=yes \\
  -o ConnectTimeout=10 \\
  -o LogLevel=ERROR \\
  -R 127.0.0.1:${BRIDGE_PORT}:127.0.0.1:${BRIDGE_PORT} \\
  ${GATEWAY_HOST}
EOF
chmod 700 "$BIN/marketing-ai-tunnel.sh"

write_bridge_plist() {
  cat > "$AGENTS/${LABEL_BRIDGE}.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LABEL_BRIDGE}</string>
	<key>ProgramArguments</key>
	<array>
		<string>${NODE_BIN}</string>
		<string>--env-file-if-exists=${SUPPORT}/bridge.env</string>
		<string>${BIN}/marketing-ai-bridge.mjs</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>HOME</key>
		<string>${HOME}</string>
		<key>PATH</key>
		<string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
		<key>MARKETING_AI_BRIDGE_PORT</key>
		<string>${BRIDGE_PORT}</string>
		<key>MARKETING_AI_MODEL</key>
		<string>${MARKETING_AI_MODEL:-deepseek-v4.1-flash}</string>
		<key>MARKETING_AI_KEYCHAIN_SERVICE</key>
		<string>${MARKETING_AI_KEYCHAIN_SERVICE:-opencode-go}</string>
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>10</integer>
	<key>StandardOutPath</key>
	<string>${LOGS}/bridge.log</string>
	<key>StandardErrorPath</key>
	<string>${LOGS}/bridge.log</string>
	<key>Umask</key>
	<integer>63</integer>
	<key>ProcessType</key>
	<string>Background</string>
</dict>
</plist>
EOF
}

write_tunnel_plist() {
  cat > "$AGENTS/${LABEL_TUNNEL}.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LABEL_TUNNEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>/bin/sh</string>
		<string>${BIN}/marketing-ai-tunnel.sh</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>HOME</key>
		<string>${HOME}</string>
		<key>PATH</key>
		<string>/usr/bin:/bin:/usr/sbin:/sbin</string>
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>10</integer>
	<key>StandardOutPath</key>
	<string>${LOGS}/tunnel.log</string>
	<key>StandardErrorPath</key>
	<string>${LOGS}/tunnel.log</string>
	<key>Umask</key>
	<integer>63</integer>
	<key>ProcessType</key>
	<string>Background</string>
</dict>
</plist>
EOF
}

write_bridge_plist
write_tunnel_plist
chmod 600 "$AGENTS/${LABEL_BRIDGE}.plist" "$AGENTS/${LABEL_TUNNEL}.plist"

DOMAIN="gui/$(id -u)"
for LABEL in "$LABEL_BRIDGE" "$LABEL_TUNNEL"; do
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  launchctl bootstrap "$DOMAIN" "$AGENTS/$LABEL.plist"
  launchctl enable "$DOMAIN/$LABEL" 2>/dev/null || true
done
launchctl kickstart -k "$DOMAIN/$LABEL_BRIDGE"
launchctl kickstart -k "$DOMAIN/$LABEL_TUNNEL"

echo "installed: ${LABEL_BRIDGE} (127.0.0.1:${BRIDGE_PORT}) + ${LABEL_TUNNEL} (-> ${GATEWAY_HOST} 127.0.0.1:${BRIDGE_PORT})"
echo "health: curl -s http://127.0.0.1:${BRIDGE_PORT}/healthz"
echo "logs: ${LOGS}/bridge.log ${LOGS}/tunnel.log"
