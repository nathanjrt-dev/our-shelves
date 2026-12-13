# Our shelves — runs anywhere Docker does (home server, NAS, VPS, Render, Railway, Fly…)
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY public ./public
COPY src ./src
COPY server ./server
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data
VOLUME /data
EXPOSE 8080
USER node
HEALTHCHECK --interval=1m --timeout=5s CMD wget -qO- http://127.0.0.1:8080/api/auth/status >/dev/null || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "server/node.mjs"]
