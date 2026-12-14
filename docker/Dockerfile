# PrismSearch Docker 多阶段构建
#
# 默认构建为轻量镜像：不包含 Playwright（npm 包与浏览器都不装，体积约 -400MB），
# 浏览器渲染抓取默认关闭。需要渲染时推荐两种方式：
#   1. 启动 TS Worker（docker compose --profile with-workers），由主服务委派渲染请求
#   2. 在本镜像内安装浏览器，见文件末尾说明
#
# 安全：容器内监听 0.0.0.0，服务启动时会强制检查鉴权——
# 未设置 PRISMSEARCH_AUTH_TOKENS（或 security.auth）时直接拒绝启动，不会裸奔暴露。
#
# 基础镜像按 digest 固定（tag 仅便于阅读）。升级时更新 digest：
#   https://hub.docker.com/_/node/tags?name=22-bookworm-slim
#
# 为什么用 Debian slim（glibc）而不是 alpine（musl）：
# better-sqlite3 的预编译二进制只覆盖 glibc 平台。alpine 上 `npm ci` 会退化为
# node-gyp 源码编译，在发布流水线的 QEMU arm64 构建里实测超过 6 小时（GitHub Actions
# 单个 job 上限），导致 v0.4.3 的主镜像构建被取消、GHCR 与 GitHub Release 缺失。
# 换成 glibc 后两个架构都走预编译包；顺带解决了「镜像内启用浏览器」需要 glibc 的
# 限制（Chromium 不支持 musl）。

# 阶段1：安装依赖并构建 TypeScript
FROM node:22-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d AS builder
WORKDIR /app
# 预编译包缺失时的兜底编译工具链（构建阶段用，不进运行镜像）
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
# playwright 是可选依赖，镜像内不使用；构建期也不下载浏览器二进制
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src/ ./src/
# 构建后裁掉 devDependencies 与可选依赖（目前只有 playwright），
# 剩下的 node_modules 直接拷进运行镜像，运行镜像里不需要编译工具链
RUN npm run build \
    && npm prune --omit=dev --omit=optional \
    && npm cache clean --force

# 阶段2：生产运行环境
FROM node:22-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d AS runner
WORKDIR /app

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
# 只带随包分发的示例配置，不把本地配置（config/local* 等）打进镜像
COPY config/default.yaml config/http.yaml ./config/
# Apache-2.0 再分发要求附带许可证与 NOTICE
COPY LICENSE NOTICE ./

# 创建数据和日志目录；缓存库放在可挂载的数据目录
RUN mkdir -p /app/data /app/logs

# 创建非root用户
RUN groupadd -g 1001 prismsearch \
    && useradd -u 1001 -g prismsearch -s /bin/sh -m prismsearch \
    && chown -R prismsearch:prismsearch /app

USER prismsearch

# 环境变量
ENV NODE_ENV=production
ENV PRISMSEARCH_HOME=/app/data
ENV PRISMSEARCH_SERVER_TRANSPORT=http
ENV PRISMSEARCH_SERVER_HOST=0.0.0.0
ENV PRISMSEARCH_SERVER_PORT=3000
# 镜像内默认关闭浏览器抓取器（未安装 playwright），HTTP 抓取不受影响
ENV PRISMSEARCH_FETCHER_BROWSER_ENABLED=false

EXPOSE 3000

# 健康检查（/health 无需鉴权）；用 node 自带 fetch，避免依赖 wget/curl
HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PRISMSEARCH_SERVER_PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]

# ============================================================
# 可选：在容器内启用浏览器渲染（更推荐用 TS Worker）
# 基础镜像已是 glibc，无需更换；只需三步：
# 1. builder 阶段去掉 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD，
#    npm prune 改为只 --omit=dev（保留 playwright）
# 2. runner 阶段追加（需 root，放在 USER prismsearch 之前）：
#      ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
#      RUN npx playwright install --with-deps chromium && \
#          chown -R prismsearch:prismsearch /ms-playwright
# 3. 去掉 PRISMSEARCH_FETCHER_BROWSER_ENABLED=false（或运行时覆盖为 true）
# ============================================================
