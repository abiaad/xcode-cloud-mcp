#!/usr/bin/env node
// Checks the credentials outside Claude: `npm run check` with the same env vars as the MCP config.
import { AscClient, loadConfig } from '../src/asc.mjs';
import { tools } from '../src/tools.mjs';

try {
  const client = new AscClient({ config: () => loadConfig() });
  const products = await tools.find((t) => t.name === 'list_products').handler({}, { client });
  console.log(`OK: the key works. Xcode Cloud products (${products.length}):`);
  for (const p of products) console.log(`  - ${p.name} (${p.type}) ${p.id}`);
} catch (err) {
  console.error(`FAILED: ${err.message}`);
  process.exit(1);
}
