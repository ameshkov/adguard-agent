import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createConnection } from '@playwright/mcp';
import { ADGUARD_TOOLS } from '../dist/worker/adguard/tools.js';
import { PLAYWRIGHT_MCP_CONFIG, filterPlaywrightTools } from '../dist/worker/playwright.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const server = await createConnection(PLAYWRIGHT_MCP_CONFIG, async () => {
  throw new Error('Tool catalog generation does not open a browser context.');
});
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: 'adguard-agent-tool-catalog', version: '1.0.0' });
try {
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const result = await client.listTools();
  const catalog = [...filterPlaywrightTools(result.tools), ...ADGUARD_TOOLS];
  const target = path.join(repoRoot, 'src', 'shared', 'tool-catalog.json');
  writeFileSync(target, JSON.stringify(catalog, null, 2) + '\n', 'utf8');
  console.log('Wrote ' + catalog.length + ' tools to ' + target);
} finally {
  await client.close().catch(() => undefined);
  await server.close().catch(() => undefined);
}
