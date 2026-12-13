# ---- build ----
FROM node:22-bookworm-slim AS build
# Compilers for the SQLite driver, in case no prebuilt binary matches this platform.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

# ---- run ----
FROM node:22-bookworm-slim
# Filled in by the GitHub workflow so the Admin page can tell which version is running.
ARG APP_REVISION=dev
ARG APP_BUILT_AT=
ARG IMAGE_TAG=
ENV APP_REVISION=$APP_REVISION APP_BUILT_AT=$APP_BUILT_AT IMAGE_TAG=$IMAGE_TAG
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
