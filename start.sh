#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
mkdir -p data files/downloads files/backup
if [ "${1:-}" = native ]; then
    [ "$(id -u)" != 0 ] || { echo '请使用普通账号运行原生服务'; exit 1; }
    [ -x .venv/bin/python ] || python3 -m venv .venv
    if ! cmp -s requirements.txt .venv/requirements.installed; then
        .venv/bin/python -m pip install -r requirements.txt
        cp requirements.txt .venv/requirements.installed
    fi
    [ -x BaiduPCS-Go ] || .venv/bin/python fetch_cli.py
    echo "控制台默认地址 http://127.0.0.1:8080 ，密码文件 data/admin-password"
    exec .venv/bin/python app.py
fi
if [ ! -f .env ]; then
    if [ "$(id -u)" = 0 ]; then
        echo '请用普通用户启动，或在 .env 指定非零 PUID、PGID 并预先设置挂载目录权限'
        exit 1
    fi
    printf 'PUID=%s\nPGID=%s\n' "$(id -u)" "$(id -g)" > .env
fi
docker compose up -d --build --wait
echo "服务已启动，控制台地址见下方，密码文件为 data/admin-password"
docker compose port panpilot 8080
