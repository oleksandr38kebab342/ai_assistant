# Node 22 is what engines and CI (.github/workflows/ci.yml) test against; the image runs the same major.
FROM node:22-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public
COPY tsconfig.json knowledge.config.json site.config.json ./

# Embedding model and LLM tokenizer are downloaded on first start into this volume.
# Runtime state (admin users, manual records, quarantine) is written under /app/data as the node user.
RUN mkdir -p /app/.cache/models /app/data && chown -R node:node /app/.cache /app/data
VOLUME ["/app/.cache/models"]
EXPOSE 8787
USER node
CMD ["node", "--import", "tsx", "src/server.ts"]
