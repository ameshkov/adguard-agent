import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createConnection } from '@playwright/mcp';
import { describe, expect, it } from 'vitest';
import toolCatalog from '../../../src/shared/tool-catalog.json' with { type: 'json' };
import { ADGUARD_TOOLS } from '../../../src/worker/adguard/tools.js';
import { PLAYWRIGHT_MCP_CONFIG, filterPlaywrightTools } from '../../../src/worker/playwright.js';

describe('packaged tool catalog', () => {
  it('matches the current Playwright and AdGuard tool definitions', async () => {
    const server = await createConnection(PLAYWRIGHT_MCP_CONFIG, async () => {
      throw new Error('Tool catalog check does not open a browser context.');
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'adguard-agent-tool-catalog-test', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.listTools();
      const expected = [...filterPlaywrightTools(result.tools), ...ADGUARD_TOOLS];
      expect(toolCatalog).toEqual(expected);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });
});
