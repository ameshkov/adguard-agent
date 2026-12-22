FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS base

FROM base AS extension
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL -o /tmp/chrome-mv3.zip https://github.com/AdguardTeam/AdguardBrowserExtension/releases/download/v5.6.3/chrome-mv3.zip
RUN echo "51ae829f5a53c02d3ee88651d949d9005620894071390d64e2700eeca8381fa1  /tmp/chrome-mv3.zip" | sha256sum -c -
RUN mkdir -p /opt/adguard && unzip -q /tmp/chrome-mv3.zip -d /opt/adguard && rm /tmp/chrome-mv3.zip

FROM base AS build
WORKDIR /app
RUN npm install -g pnpm@11.25.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

FROM base AS production-deps
WORKDIR /app
RUN npm install -g pnpm@11.25.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile

FROM base AS runtime
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./package.json
COPY LICENSE /app/LICENSE
COPY THIRD_PARTY_NOTICES.md /app/THIRD_PARTY_NOTICES.md
RUN ./node_modules/.bin/playwright install --with-deps chromium && rm -rf /var/lib/apt/lists/*
COPY --from=extension /opt/adguard /opt/adguard
RUN chmod 0777 /opt/adguard && mkdir -p /work && chown node:node /work && mkdir -p /data && chmod 0777 /data
USER node
EXPOSE 8765
CMD ["node", "/app/dist/worker/main.js"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD node -e "fetch('http://127.0.0.1:8765/health', { headers: { Authorization: 'Bearer ' + process.env.ADGUARD_WORKER_TOKEN } }).then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1))"
