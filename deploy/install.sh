#!/usr/bin/env bash
#
# 实人打卡 · Linux 一键部署
# ---------------------------------------------------------------
# 用法：
#   sudo bash deploy/install.sh
#       仅部署应用，监听 8099 端口（HTTP，需自行配 TLS）
#
#   sudo DOMAIN=clock.example.com EMAIL=you@example.com bash deploy/install.sh
#       额外配置 Nginx 反向代理 + Let's Encrypt 免费证书（推荐）
#
# 可选环境变量：
#   PORT=8099         应用端口
#   RUN_USER=clockin  运行用户
#   NO_NGINX=1        跳过 Nginx 配置
#
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVICE="face-clockin"
RUN_USER="${RUN_USER:-clockin}"
PORT="${PORT:-8099}"
DOMAIN="${DOMAIN:-}"
EMAIL="${EMAIL:-}"
NO_NGINX="${NO_NGINX:-0}"

info() { printf '\033[36m[信息]\033[0m %s\n' "$*"; }
ok()   { printf '\033[32m[完成]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[注意]\033[0m %s\n' "$*"; }
die()  { printf '\033[31m[错误]\033[0m %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- 前置检查
[ "$(id -u)" -eq 0 ] || die "请使用 root 运行：sudo bash deploy/install.sh"
[ -f "$APP_DIR/server.js" ] || die "未找到 server.js，请在项目目录内运行"

case "$APP_DIR" in
  /root/*) warn "应用目录在 /root 下，服务用户可能无权访问，建议移到 /opt/face-clockin" ;;
esac

if [ -f /etc/os-release ]; then
  . /etc/os-release
  info "系统：${PRETTY_NAME:-unknown}"
fi

# ---------------------------------------------------------------- Node.js
need_node=0
if command -v node >/dev/null 2>&1; then
  major="$(node -p 'process.versions.node.split(".")[0]')"
  if [ "$major" -lt 18 ]; then
    warn "Node.js 版本过低（$(node -v)），需要 18 及以上"
    need_node=1
  else
    ok "Node.js 已就绪：$(node -v)"
  fi
else
  need_node=1
fi

if [ "$need_node" -eq 1 ]; then
  info "正在安装 Node.js 20.x…"
  if command -v apt-get >/dev/null 2>&1; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y nodejs
  elif command -v dnf >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
    dnf install -y nodejs
  elif command -v yum >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
    yum install -y nodejs
  else
    die "无法自动安装 Node.js，请手动安装 18+ 后重试"
  fi
  ok "Node.js 安装完成：$(node -v)"
fi

NODE_BIN="$(command -v node)"

# ---------------------------------------------------------------- 运行用户
if ! id -u "$RUN_USER" >/dev/null 2>&1; then
  info "创建运行用户 $RUN_USER"
  useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$RUN_USER" 2>/dev/null \
    || useradd -r -d "$APP_DIR" -s /sbin/nologin "$RUN_USER"
fi
ok "运行用户：$RUN_USER"

# ---------------------------------------------------------------- 依赖
info "安装生产依赖…"
cd "$APP_DIR"
if [ ! -d node_modules ]; then
  npm install --omit=dev --no-audit --no-fund 2>/dev/null \
    || npm install --production --no-audit --no-fund
else
  npm install --omit=dev --no-audit --no-fund >/dev/null 2>&1 \
    || npm install --production --no-audit --no-fund >/dev/null 2>&1 || true
fi
ok "依赖就绪"

# ---------------------------------------------------------------- 目录与权限
mkdir -p "$APP_DIR/data/shots" "$APP_DIR/data/photos" "$APP_DIR/certs"
chown -R "$RUN_USER":"$RUN_USER" "$APP_DIR"
chmod 700 "$APP_DIR/data"
ok "数据目录：$APP_DIR/data"

# ---------------------------------------------------------------- 端口
if node -e "
const fs=require('fs');
const p='$APP_DIR/config.json';
let c={};
try{c=JSON.parse(fs.readFileSync(p,'utf8'))}catch(e){}
c.port=Number('$PORT');
if(!c.host) c.host='0.0.0.0';
fs.writeFileSync(p, JSON.stringify(c,null,2));
" 2>/dev/null; then
  ok "端口配置：$PORT"
else
  warn "config.json 写入失败（首次启动会自动生成）"
fi

# ---------------------------------------------------------------- systemd
info "写入 systemd 服务…"
cat > "/etc/systemd/system/${SERVICE}.service" <<EOF
[Unit]
Description=Face ClockIn (实人打卡)
Documentation=file://${APP_DIR}/README.md
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${RUN_USER}
Group=${RUN_USER}
WorkingDirectory=${APP_DIR}
ExecStart=${NODE_BIN} ${APP_DIR}/server.js
Restart=always
RestartSec=3
Environment=NODE_ENV=production
StandardOutput=journal
StandardError=journal
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=${APP_DIR}/data ${APP_DIR}

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1 || true
systemctl restart "$SERVICE"
sleep 2

if systemctl is-active --quiet "$SERVICE"; then
  ok "服务已启动：systemctl status $SERVICE"
else
  die "服务启动失败，请执行：journalctl -u $SERVICE -n 50 --no-pager"
fi

# ---------------------------------------------------------------- 防火墙
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  if [ -n "$DOMAIN" ] && [ "$NO_NGINX" != "1" ]; then
    ufw allow 80/tcp >/dev/null 2>&1 || true
    ufw allow 443/tcp >/dev/null 2>&1 || true
    info "ufw 已放行 80/443"
  else
    ufw allow "$PORT"/tcp >/dev/null 2>&1 || true
    info "ufw 已放行 $PORT"
  fi
fi

# ---------------------------------------------------------------- Nginx + TLS
if [ -n "$DOMAIN" ] && [ "$NO_NGINX" != "1" ]; then
  info "配置 Nginx 反向代理：$DOMAIN → 127.0.0.1:$PORT"

  # 后面有 Nginx 时只监听本机，避免绕过 TLS 直连端口
  node -e "
const fs=require('fs');
const p='$APP_DIR/config.json';
const c=JSON.parse(fs.readFileSync(p,'utf8'));
c.host='127.0.0.1';
fs.writeFileSync(p, JSON.stringify(c,null,2));
"
  systemctl restart "$SERVICE"

  if ! command -v nginx >/dev/null 2>&1; then
    info "安装 Nginx…"
    if command -v apt-get >/dev/null 2>&1; then
      apt-get update -qq && apt-get install -y nginx
    elif command -v dnf >/dev/null 2>&1; then
      dnf install -y nginx
    elif command -v yum >/dev/null 2>&1; then
      yum install -y nginx
    fi
  fi

  CONF_DIR="/etc/nginx/conf.d"
  [ -d /etc/nginx/sites-available ] && CONF_DIR="/etc/nginx/sites-available"
  CONF_FILE="${CONF_DIR}/face-clockin.conf"

  cat > "$CONF_FILE" <<EOF
server {
    listen 80;
    server_name ${DOMAIN};

    client_max_body_size 16m;

    location / {
        proxy_pass http://127.0.0.1:${PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 120s;
    }
}
EOF

  if [ "$CONF_DIR" = "/etc/nginx/sites-available" ] && [ -d /etc/nginx/sites-enabled ]; then
    ln -sf "$CONF_FILE" /etc/nginx/sites-enabled/face-clockin.conf
  fi

  nginx -t >/dev/null 2>&1 || die "Nginx 配置有误，请检查 $CONF_FILE"
  systemctl reload nginx 2>/dev/null || systemctl restart nginx
  ok "Nginx 已生效"

  if command -v certbot >/dev/null 2>&1; then
    info "申请 Let's Encrypt 证书…"
    if [ -n "$EMAIL" ]; then
      certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m "$EMAIL" --redirect \
        && ok "HTTPS 已启用：https://$DOMAIN" \
        || warn "证书申请失败，请检查域名解析是否已指向本机"
    else
      warn "未提供 EMAIL，跳过自动申请证书。手动执行：certbot --nginx -d $DOMAIN"
    fi
  else
    warn "未安装 certbot，跳过证书申请。安装后执行："
    warn "  apt install -y certbot python3-certbot-nginx && certbot --nginx -d $DOMAIN"
  fi
fi

# ---------------------------------------------------------------- 收尾
TOKEN="$(node -p "try{require('$APP_DIR/config.json').adminToken||''}catch(e){''}" 2>/dev/null || echo '')"

echo
echo "============================================================"
ok "部署完成"
echo "------------------------------------------------------------"
echo "  应用目录 : $APP_DIR"
echo "  服务管理 : systemctl {status|restart|stop} $SERVICE"
echo "  实时日志 : journalctl -u $SERVICE -f"
if [ -n "$DOMAIN" ] && [ "$NO_NGINX" != "1" ]; then
  echo "  访问地址 : https://$DOMAIN"
else
  echo "  访问地址 : http://<服务器IP>:$PORT"
  echo "  提示     : 摄像头与定位需要 HTTPS，正式使用请务必配好证书"
fi
[ -n "$TOKEN" ] && echo "  管理口令 : $TOKEN"
echo "------------------------------------------------------------"
echo "  下一步："
echo "   1) 浏览器打开 /admin.html，用管理口令登录"
echo "   2) 「打卡点」用当前位置填充坐标并设置半径"
echo "   3) 「录入人脸」按提示完成活体核验建档"
echo "============================================================"
