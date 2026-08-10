#!/bin/sh
set -eu

# VNC 仅由容器内的 websockify 访问；外部访问必须先通过主服务登录会话。
exec x11vnc -display :99 -nopw -forever -shared -rfbport 5900 -localhost -noxrecord -noxfixes -noxdamage
