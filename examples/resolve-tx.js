// Fetch a transaction by signature and resolve its account keys via AltCache.
//
//   SOLANA_RPC=https://your-rpc.com node examples/resolve-tx.js <signature>
//
// e.g.:
//   SOLANA_RPC=https://api.mainnet-beta.solana.com \
//     node examples/resolve-tx.js 5K1...

import { Connection } from '@solana/web3.js';
import { AltCache } from '../src/index.js';

const rpc = process.env.SOLANA_RPC ?? 'https://api.mainnet-beta.solana.com';
const sig = process.argv[2];

if (!sig) {
  console.error('Usage: node examples/resolve-tx.js <signature>');
  process.exit(1);
}

const connection = new Connection(rpc, 'confirmed');
const altCache = new AltCache({ connection });

altCache.on('preloaded',   (s) => console.log(`[preloaded]   ${s.count}/${s.total} in ${s.durationMs}ms`));
altCache.on('lazyFetched', (s) => console.log(`[lazyFetched] ${s.count} ALTs`));
altCache.on('error',       (err) => console.error('[error]', err.message));

const tx = await connection.getTransaction(sig, {
  commitment: 'confirmed',
  maxSupportedTransactionVersion: 0,
});
if (!tx) {
  console.error(`tx ${sig} not found`);
  process.exit(1);
}

// First call: cache empty, lookups missed → null + lazy fetch.
let allKeys = altCache.resolve(tx.transaction);
if (!allKeys) {
  console.log('first resolve missed — waiting 1s for lazy fetch');
  await new Promise((r) => setTimeout(r, 1000));
  allKeys = altCache.resolve(tx.transaction);
}

if (allKeys) {
  console.log(`resolved ${allKeys.length} accounts:`);
  for (const k of allKeys) console.log('  ' + k);
} else {
  console.log('still missing — try a longer wait or pre-load the ALTs explicitly');
}

console.log('\nstats:', altCache.stats());
