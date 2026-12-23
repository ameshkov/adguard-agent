FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS base

FROM base AS extension
ARG ADGUARD_VERSION=5.6.3
ARG ADGUARD_SHA256=51ae829f5a53c02d3ee88651d949d9005620894071390d64e2700eeca8381fa1
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL -o /tmp/chrome-mv3.zip "https://github.com/AdguardTeam/AdguardBrowserExtension/releases/download/v${ADGUARD_VERSION}/chrome-mv3.zip"
RUN echo "${ADGUARD_SHA256}  /tmp/chrome-mv3.zip" | sha256sum -c -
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
ARG ADGUARD_VERSION=5.6.3
ARG ADGUARD_SHA256=51ae829f5a53c02d3ee88651d949d9005620894071390d64e2700eeca8381fa1
ARG CHROME_VERSION=
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV ADGUARD_CHROME_EXECUTABLE_PATH=/opt/chrome-for-testing/chrome
WORKDIR /app
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./package.json
COPY LICENSE /app/LICENSE
COPY THIRD_PARTY_NOTICES.md /app/THIRD_PARTY_NOTICES.md
RUN ADGUARD_VERSION="${ADGUARD_VERSION}" ADGUARD_SHA256="${ADGUARD_SHA256}" node -e "const fs = require('node:fs'); const file = '/app/THIRD_PARTY_NOTICES.md'; const text = fs.readFileSync(file, 'utf8').replaceAll('v5.6.3', 'v' + process.env.ADGUARD_VERSION).replaceAll('51ae829f5a53c02d3ee88651d949d9005620894071390d64e2700eeca8381fa1', process.env.ADGUARD_SHA256); fs.writeFileSync(file, text);"
RUN if [ -n "$CHROME_VERSION" ]; then \
      ARCH="$(dpkg --print-architecture)"; \
      if [ "$ARCH" = "arm64" ]; then CHROME_PLATFORM="linux-arm64"; else CHROME_PLATFORM="linux64"; fi; \
      ./node_modules/.bin/patchright install-deps chromium && \
      apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip && \
      if ! curl -fsSL -o /tmp/chrome.zip "https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/${CHROME_PLATFORM}/chrome-${CHROME_PLATFORM}.zip"; then echo "Chrome for Testing ${CHROME_VERSION} is not available for ${CHROME_PLATFORM}." >&2; exit 1; fi && \
      mkdir -p /opt/chrome-for-testing && \
      unzip -q /tmp/chrome.zip -d /opt/chrome-for-testing && \
      rm /tmp/chrome.zip && \
      ln -s "/opt/chrome-for-testing/chrome-${CHROME_PLATFORM}/chrome" /opt/chrome-for-testing/chrome && \
      /opt/chrome-for-testing/chrome --version | grep -F "${CHROME_VERSION}" && \
      rm -rf /var/lib/apt/lists/*; \
    else \
      ./node_modules/.bin/patchright install --with-deps chromium && rm -rf /var/lib/apt/lists/*; \
    fi
COPY --from=extension /opt/adguard /opt/adguard
RUN chmod 0777 /opt/adguard && mkdir -p /work && chown node:node /work && mkdir -p /data && chmod 0777 /data
USER node
EXPOSE 8765
CMD ["node", "/app/dist/worker/main.js"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD node -e "fetch('http://127.0.0.1:8765/health', { headers: { Authorization: 'Bearer ' + process.env.ADGUARD_WORKER_TOKEN } }).then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1))"
