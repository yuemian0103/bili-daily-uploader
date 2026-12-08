#!/bin/sh
# 容器入口脚本：按需降权（PUID / PGID）后启动服务。
#
# 容器默认以 root 运行。这样修复出来的文件会属于 root，在 NAS 上不太方便。
# 设置 PUID / PGID（一般是 NAS 上你自己的用户 ID，例如 1000）后，服务会以这个用户运行，
# 数据目录（/data）在每次启动时都会自动改成属于这个用户；录像目录不会被改动。
set -e

if [ "$(id -u)" = "0" ] && [ -n "${PUID:-}" ] && [ -z "${BILI_DAILY_DROPPED:-}" ]; then
    PGID="${PGID:-$PUID}"
    export BILI_DAILY_DROPPED=1
    export HOME=/data
    data="${BILI_DAILY_DATA:-/data}"
    # 先把数据目录交给这个用户（只改数据目录）。Docker 新建的目录属于 root，空的数据卷每次启动也会被改回 root，
    # 不先处理的话，换用户以后写不了数据目录，服务一启动就会退出。
    # 改不了（只读挂载、网络文件系统）时不在这里中断，留给服务启动时报告具体原因。
    if [ "${PUID}" != "0" ] && [ -d "${data}" ]; then
        chown -R "${PUID}:${PGID}" "${data}" 2>/dev/null || echo "[入口] 没能把数据目录 ${data} 改成属于 UID=${PUID}（只读挂载或网络文件系统上会这样）" >&2
    fi
    # 换成指定用户后重新执行本脚本（带着 BILI_DAILY_DROPPED，所以不会再进这个分支）
    if command -v su-exec >/dev/null 2>&1; then
        echo "[入口] 以 UID=${PUID} GID=${PGID} 运行（PUID / PGID）"
        exec su-exec "${PUID}:${PGID}" "$0" "$@"
    elif command -v setpriv >/dev/null 2>&1; then
        echo "[入口] 以 UID=${PUID} GID=${PGID} 运行（PUID / PGID）"
        exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups "$0" "$@"
    fi
    echo "[入口] 镜像里没有 su-exec / setpriv，忽略 PUID / PGID，以 root 运行" >&2
fi

exec node main/web.js
