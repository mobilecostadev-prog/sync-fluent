import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db/connections.js';
import { fetchTriggerDefinitions } from '../src/engine/metadata.js';
import { physicalRoutineName } from '../src/identifier.js';
import { findLeftoverMarkers, loadResolver, transpile } from '../src/engine/transpiler.js';

async function main(): Promise<void> {
  const cfg = loadConfig();
  const pool = createPool(cfg.sourceUrl, 'source', cfg);
  const client = await pool.connect();
  let failed = 0;
  try {
    const resolver = await loadResolver(client);
    const defs = await fetchTriggerDefinitions(client);
    console.log(`trigger definitions: ${defs.length}`);
    for (const def of defs) {
      const fn = physicalRoutineName(def.rotina, def.tmodo, cfg);
      try {
        const sql = transpile(def.stmt ?? '', resolver, cfg);
        const leftover = findLeftoverMarkers(sql);
        const createdMatch = sql.match(/create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?"?([a-z0-9_$]+)"?\s*\(/i);
        const created = createdMatch?.[1];
        if (leftover.length > 0) {
          failed += 1;
          console.log(`LEFTOVER ${fn}: ${leftover.join(', ')}`);
        }
        if (created && created !== fn) {
          console.log(`NAME-DIFF ${fn}: stmt creates ${created}`);
        }
        if (!created) {
          console.log(`NO-CREATE-MATCH ${fn}: ${sql.slice(0, 80).replace(/\s+/g, ' ')}`);
        }
      } catch (err) {
        failed += 1;
        console.log(`ERROR ${fn}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    client.release();
    await pool.end();
  }
  console.log(`failed=${failed}`);
  if (failed > 0) process.exitCode = 1;
}

await main();
