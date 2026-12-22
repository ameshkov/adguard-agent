# Third-Party Notices

This repository and the worker image contain or use the following third-party components.

## AdGuard Browser Extension v5.6.3

- Component: AdGuard Browser Extension
- Version: v5.6.3
- License: GPL-3.0
- Location in the worker image: /opt/adguard
- Distribution form: unmodified upstream package in /opt/adguard
- Source URL: https://github.com/AdguardTeam/AdguardBrowserExtension/tree/v5.6.3
- Release archive URL: https://github.com/AdguardTeam/AdguardBrowserExtension/releases/download/v5.6.3/chrome-mv3.zip
- Release archive asset: chrome-mv3.zip
- Release archive SHA-256: 51ae829f5a53c02d3ee88651d949d9005620894071390d64e2700eeca8381fa1

The AdGuard Browser Extension is licensed under GPL-3.0. The worker image conveys the unmodified upstream extension package. The license text is in /app/LICENSE and in this repository at LICENSE.

Written offer: the complete corresponding source code for the unmodified AdGuard Browser Extension v5.6.3 is available at https://github.com/AdguardTeam/AdguardBrowserExtension/tree/v5.6.3. For any recipient of this image, the corresponding source is available from that source URL for at least three years from the date of distribution.

## Playwright

- Component: Playwright
- Version: 1.67.0-alpha-2026-12-17
- License: Apache-2.0

## Playwright MCP

- Component: Playwright MCP
- Version: 0.0.88
- License: Apache-2.0

## Chromium

Chromium uses its own open-source license. Chromium browser binaries are installed in the worker image at /ms-playwright for the default Playwright build. An image prepared with `--chrome-version` installs Chrome for Testing under /opt/chrome-for-testing.

## Notice Files

The worker image contains the full license and notice files at /app/LICENSE and /app/THIRD_PARTY_NOTICES.md. These files stay outside /opt/adguard so the extension files remain unmodified. The /opt/adguard directory has mode 0777 so non-root Chromium can read the extension files.
