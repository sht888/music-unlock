FROM node:22-alpine

WORKDIR /app

# 云平台的反向代理必须能打到进程 → 容器内固定监听 0.0.0.0
ENV HOST=0.0.0.0 \
    PORT=8080 \
    NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=384

# 本项目零 npm 依赖，只用 node: 内置模块 → 不跑 npm install，镜像只装源码
COPY package.json ./
COPY server ./server
COPY public ./public

EXPOSE 8080

# 健康检查直接用 node 内置 fetch（alpine 镜像里没有 curl/wget 保证）
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/app.js"]
