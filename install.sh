#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${AGY_ROUTER_REPO:-https://github.com/raxixi/agy-router.git}"
DEFAULT_DIR="/opt/agy-router"
if [ "$(id -u)" -ne 0 ] && [ ! -w /opt ]; then
  DEFAULT_DIR="$HOME/agy-router"
fi
INSTALL_DIR="${AGY_ROUTER_DIR:-$DEFAULT_DIR}"
PORT="${AGY_ROUTER_PORT:-8094}"

log()  { printf "\033[1;34m[agy-router]\033[0m %s\n" "$*"; }
warn() { printf "\033[1;33m[warn]\033[0m %s\n" "$*"; }
err()  { printf "\033[1;31m[error]\033[0m %s\n" "$*" >&2; exit 1; }

command -v git >/dev/null 2>&1 || err "git belum terpasang. Install dulu: sudo apt install -y git"
command -v node >/dev/null 2>&1 || err "Node.js >= 20 belum terpasang."

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 20 ]; then
  err "Butuh Node.js >= 20 (terdeteksi v$(node -v | tr -d 'v'))."
fi

AGY_BIN="$(command -v agy || echo "/usr/local/bin/agy")"
if [ ! -x "$AGY_BIN" ]; then
  warn "agy CLI belum ditemukan di PATH maupun /usr/local/bin/agy. Pastikan sudah terpasang sebelum menjalankan router."
fi

if [ -d "$INSTALL_DIR/.git" ]; then
  log "Memperbarui repo di $INSTALL_DIR ..."
  git -C "$INSTALL_DIR" pull --ff-only
else
  log "Meng-clone $REPO_URL ke $INSTALL_DIR ..."
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

cd "$INSTALL_DIR"
chmod +x "$INSTALL_DIR/install.sh" 2>/dev/null || true

ADMIN_KEY_GENERATED=""
if [ ! -f .env ]; then
  ADMIN_KEY_GENERATED="$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")"
  cat > .env <<EOF
AGY_ROUTER_ADMIN_KEY=$ADMIN_KEY_GENERATED
AGY_ROUTER_HOST=127.0.0.1
AGY_ROUTER_PORT=$PORT
AGY_ROUTER_PUBLIC_URL=
AGY_BIN=$AGY_BIN
EOF
  chmod 600 .env
  log "File .env dibuat dengan AGY_ROUTER_ADMIN_KEY acak (chmod 600)."
else
  log "File .env sudah ada (dibiarkan apa adanya)."
fi

printf "\n\033[1;32mSelesai! AGY Router siap di %s\033[0m\n" "$INSTALL_DIR"
if [ -n "$ADMIN_KEY_GENERATED" ]; then
  printf "  Admin Key : \033[1m%s\033[0m\n" "$ADMIN_KEY_GENERATED"
fi
printf "\nJalankan cepat:\n  cd %s && npm start\n" "$INSTALL_DIR"
printf "\nAtau sebagai service systemd:\n  sudo cp %s/agy-router.service /etc/systemd/system/\n  sudo systemctl daemon-reload\n  sudo systemctl enable --now agy-router.service\n" "$INSTALL_DIR"
printf "\nCek health:\n  curl http://127.0.0.1:%s/health\n\n" "$PORT"
