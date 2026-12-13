FROM node:24-alpine AS builder
WORKDIR /build/web
COPY web/package*.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM node:24-alpine AS runtime
WORKDIR /app
COPY server/ ./server/
COPY --from=builder /build/web/dist ./web/dist
RUN mkdir -p /data && chown -R node:node /app /data
USER node
ENV NODE_ENV=production \
    PORT=4789 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    WEB_DIST_DIR=/app/web/dist
EXPOSE 4789
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4789)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/src/index.mjs"]
