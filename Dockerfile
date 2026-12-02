FROM node:22-alpine

WORKDIR /app

# 云平台的反向代理必须能打到进程 → 容器内固定监听 0.0.0.0
# 端口故意不写进 ENV：本地/Render/Fly 走默认 8080，Hugging Face Spaces（注入 SPACE_ID）走 7860，
# 由 server/app.js 里的 SPACE_ID 分支决定；平台注入 PORT 时以 PORT 为准。
ENV HOST=0.0.0.0 \
    NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=384

# 本项目零 npm 依赖，只用 node: 内置模块 → 不跑 npm install，镜像只装源码
COPY package.json ./
COPY server ./server
COPY public ./public

# 8080 = 本地 / Render / Fly / Railway 给的默认端口；7860 = Hugging Face Spaces Docker SDK 的固定端口
EXPOSE 8080
EXPOSE 7860

# 健康检查直接用 node 内置 fetch（alpine 镜像里没有 curl/wget 保证）
# 端口跟 app.js 同一套规则：显式 PORT > SPACE_ID 时的 7860 > 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const p=process.env.PORT||(process.env.SPACE_ID?7860:8080);fetch('http://127.0.0.1:'+p+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/app.js"]
