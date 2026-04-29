// Preload a list of ALT addresses (one per line, JSON array, or comma-separated)
// and print stats. Useful as a startup step in a pipeline.
//
//   SOLANA_RPC=https://your-rpc.com node examples/preload-known.js <alts.txt|alts.json|"a,b,c">

import { Connection } from '@solana/web3.js';
import { readFileSync } from 'node:fs';
import { AltCache } from '../src/index.js';

const rpc = process.env.SOLANA_RPC ?? 'https://api.mainnet-beta.solana.com';
const arg = process.argv[2];

if (!arg) {
  console.error('Usage: node examples/preload-known.js <alts.txt|alts.json|"a,b,c">');
  process.exit(1);
}

let addrs;
try {
  // Try as a file
  const raw = readFileSync(arg, 'utf-8').trim();
  if (raw.startsWith('[')) {
    addrs = JSON.parse(raw);
  } else {
    addrs = raw.split(/\s+/).filter(Boolean);
  }
} catch {
  // Treat as comma-separated literal
  addrs = arg.split(',').map((s) => s.trim()).filter(Boolean);
}

console.log(`preloading ${addrs.length} ALT(s)...`);

const connection = new Connection(rpc, 'confirmed');
const altCache = new AltCache({ connection });

altCache.on('preloaded', (s) => console.log(`done — ${s.count}/${s.total} cached in ${s.durationMs}ms`));
altCache.on('error',     (err) => console.error('[error]', err.message));

await altCache.preload(addrs);

console.log('stats:', altCache.stats());
