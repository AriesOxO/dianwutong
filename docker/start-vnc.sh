#!/bin/sh
set -eu

# 显示号与端口由平台租约分配，禁止使用共享桌面的默认值。
lease_display=${1:?请指定平台租约的显示号}
lease_port=${2:?请指定平台租约的内部 VNC 端口}
case "$lease_display" in :*) ;; *) echo '显示号格式无效' >&2; exit 1 ;; esac
lease_number=${lease_display#:}
case "$lease_number" in ''|*[!0-9]*) echo '显示号格式无效' >&2; exit 1 ;; esac
case "$lease_port" in ''|*[!0-9]*) echo 'VNC 端口格式无效' >&2; exit 1 ;; esac
exec x11vnc -display "$lease_display" -nopw -forever -shared -rfbport "$lease_port" -listen 127.0.0.1 -localhost -noxrecord -noxfixes -noxdamage
