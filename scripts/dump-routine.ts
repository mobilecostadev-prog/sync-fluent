import { writeFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db/connections.js';
import { fetchRoutineByName } from '../src/engine/metadata.js';
import { loadResolver, transpile, findLeftoverMarkers } from '../src/engine/transpiler.js';

async function main(): Promise<void> {
  const name = process.argv[2] ?? 'SS_00001';
  const out = process.argv[3];
  const cfg = loadConfig();
  const pool = createPool(cfg.sourceUrl, 'source', cfg);
  const client = await pool.connect();
  try {
    const resolver = await loadResolver(client);
    const r = await fetchRoutineByName(client, name);
    if (!r) throw new Error(`routine ${name} not found`);
    const sql = transpile(r.stmt, resolver, cfg);
    console.log(`rotina=${r.rotina} modo=${r.modo} tipo=${r.tipo} leftover=${findLeftoverMarkers(sql).join(',') || 'none'}`);
    if (out) writeFileSync(out, sql, 'utf8');
    else console.log(sql);
  } finally {
    client.release();
    await pool.end();
  }
}
await main();
