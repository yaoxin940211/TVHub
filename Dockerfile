FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build && node packaging/server.mjs --directory

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/tvhub
COPY --from=build /build/release/server/ ./
RUN mkdir data downloads && chown node:node data downloads
ENV NODE_ENV=production PORT=3000 TVHUB_PUBLIC_HOST=127.0.0.1
EXPOSE 3000
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node","-e","fetch('http://127.0.0.1:'+process.env.PORT+'/api/status').then(r=>r.json()).then(s=>process.exit(s.service==='TVHub'?0:1)).catch(()=>process.exit(1))"]
CMD ["node","runtime/server.cjs"]
