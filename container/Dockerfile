# 分日投稿助手 · 容器版（NAS / Docker）
#
# 在浏览器里使用，功能与桌面版相同，处理的是 NAS（服务器）上的录像。
# 构建上下文里需要有 app/（软件代码 + 运行时依赖）和 entrypoint.sh，
# 这两者由打包脚本（npm run package 或 npm run package:container）准备好，见同目录的《容器版使用说明.txt》。
#
# 基于 Alpine Linux：比 Debian 版镜像小一半以上（约 450 MB），x86_64 和 ARM 的 NAS 都能构建。
# 国内网络拉不动 Alpine 官方源时，构建命令加上：
#   --build-arg APK_MIRROR=https://mirrors.aliyun.com/alpine

FROM node:22-alpine

# 留空使用官方源；国内可设为 https://mirrors.aliyun.com/alpine
ARG APK_MIRROR=

ENV TZ=Asia/Shanghai \
    LANG=C.UTF-8 \
    NODE_ENV=production \
    BILI_DAILY_HOST=0.0.0.0 \
    BILI_DAILY_PORT=17821 \
    BILI_DAILY_DATA=/data

# ffmpeg / ffprobe：Alpine 自带（含 libx264）；tzdata 让 TZ 生效；su-exec 用来按 PUID / PGID 换用户运行
RUN if [ -n "$APK_MIRROR" ]; then \
        sed -i "s|https://dl-cdn.alpinelinux.org/alpine|${APK_MIRROR}|g" /etc/apk/repositories; \
    fi \
    && apk add --no-cache ffmpeg tzdata ca-certificates su-exec \
    && ffmpeg -version | head -n 1

WORKDIR /app
COPY app/ /app/
COPY entrypoint.sh /entrypoint.sh
RUN chmod 755 /entrypoint.sh && mkdir -p /data

VOLUME ["/data"]
EXPOSE 17821

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.BILI_DAILY_PORT || 17821) + '/app-info').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

# 软件自己处理 SIGTERM（docker stop 时保存并退出）；docker-compose.yml 里用 init: true 兜底回收子进程
ENTRYPOINT ["/entrypoint.sh"]
