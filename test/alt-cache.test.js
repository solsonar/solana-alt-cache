// Smoke tests with a mock Connection — no real RPC required.
//
// Run with: node --test test/

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { PublicKey } from '@solana/web3.js';
import {
  AltCache,
  ALT_HEADER_SIZE,
  PUBKEY_SIZE,
  DEFAULT_BATCH_SIZE,
  DEFAULT_COMMITMENT,
} from '../src/index.js';

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeAltBuffer(pubkeys) {
  const buf = Buffer.alloc(ALT_HEADER_SIZE + pubkeys.length * PUBKEY_SIZE);
  for (let i = 0; i < pubkeys.length; i++) {
    pubkeys[i].toBuffer().copy(buf, ALT_HEADER_SIZE + i * PUBKEY_SIZE);
  }
  return buf;
}

function mockConnection(map) {
  // map: { altAddrBase58 → PublicKey[] (the addresses inside the table) }
  return {
    getMultipleAccountsInfo: async (pubkeys /*, commitment */) => {
      return pubkeys.map((pk) => {
        const addrs = map[pk.toBase58()];
        return addrs ? { data: makeAltBuffer(addrs), executable: false } : null;
      });
    },
  };
}

// Generate valid base58 pubkeys for ALTs and contained addresses.
const ALT_A_PK = PublicKey.unique();
const ALT_B_PK = PublicKey.unique();
const ALT_A    = ALT_A_PK.toBase58();
const ALT_B    = ALT_B_PK.toBase58();

const KEY_1 = PublicKey.unique();
const KEY_2 = PublicKey.unique();
const KEY_3 = PublicKey.unique();
const KEY_4 = PublicKey.unique();

// ─── Tests ──────────────────────────────────────────────────────────────────

test('exports public constants', () => {
  assert.equal(ALT_HEADER_SIZE, 56);
  assert.equal(PUBKEY_SIZE, 32);
  assert.equal(DEFAULT_BATCH_SIZE, 100);
  assert.equal(DEFAULT_COMMITMENT, 'confirmed');
});

test('AltCache throws when connection is missing', () => {
  assert.throws(() => new AltCache({}), /connection/);
  assert.throws(() => new AltCache(), /connection/);
});

test('preload populates the cache and emits "preloaded"', async () => {
  const conn = mockConnection({
    [ALT_A]: [KEY_1, KEY_2],
    [ALT_B]: [KEY_3, KEY_4],
  });
  const cache = new AltCache({ connection: conn });

  let preloadedEvent = null;
  cache.on('preloaded', (e) => { preloadedEvent = e; });

  await cache.preload([ALT_A, ALT_B]);

  assert.equal(cache.size(), 2);
  assert.equal(cache.has(ALT_A), true);
  assert.equal(cache.has(ALT_B), true);
  assert.equal(cache.stats().preloaded, 2);
  assert.equal(preloadedEvent?.count, 2);
  assert.equal(preloadedEvent?.total, 2);
});

test('resolve() returns staticAccountKeys when no ALT lookups exist', () => {
  const conn = mockConnection({});
  const cache = new AltCache({ connection: conn });
  const vtx = {
    message: {
      staticAccountKeys: [KEY_1, KEY_2],
      addressTableLookups: [],
    },
  };
  assert.deepEqual(cache.resolve(vtx), [KEY_1.toBase58(), KEY_2.toBase58()]);
  assert.equal(cache.stats().hits, 0);
  assert.equal(cache.stats().misses, 0);
});

test('resolve() merges static + writable + readonly when cache is warm', async () => {
  const conn = mockConnection({ [ALT_A]: [KEY_1, KEY_2, KEY_3, KEY_4] });
  const cache = new AltCache({ connection: conn });
  await cache.preload([ALT_A]);

  const altPubkey = ALT_A_PK;
  const vtx = {
    message: {
      staticAccountKeys: [PublicKey.unique()],
      addressTableLookups: [{
        accountKey: altPubkey,
        writableIndexes: [0, 1],
        readonlyIndexes: [2, 3],
      }],
    },
  };

  const resolved = cache.resolve(vtx);
  assert.equal(resolved.length, 5, 'static(1) + writable(2) + readonly(2)');
  assert.equal(resolved[1], KEY_1.toBase58(), 'writable[0] follows static');
  assert.equal(resolved[2], KEY_2.toBase58(), 'writable[1]');
  assert.equal(resolved[3], KEY_3.toBase58(), 'readonly[0]');
  assert.equal(resolved[4], KEY_4.toBase58(), 'readonly[1]');
  assert.equal(cache.stats().hits, 1);
});

test('resolve() returns null on miss and schedules lazy fetch', async () => {
  const conn = mockConnection({ [ALT_A]: [KEY_1, KEY_2] });
  const cache = new AltCache({ connection: conn });

  const altPubkey = ALT_A_PK;
  const vtx = {
    message: {
      staticAccountKeys: [],
      addressTableLookups: [{
        accountKey: altPubkey,
        writableIndexes: [0],
        readonlyIndexes: [1],
      }],
    },
  };

  // First call — uncached → null
  const first = cache.resolve(vtx);
  assert.equal(first, null);
  assert.equal(cache.stats().misses, 1);

  // Wait for the lazy fetch to settle
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Second call — should now hit
  const second = cache.resolve(vtx);
  assert.notEqual(second, null);
  assert.equal(second.length, 2);
  assert.equal(cache.stats().hits, 1);
});

test('out-of-range ALT indices are silently skipped', async () => {
  const conn = mockConnection({ [ALT_A]: [KEY_1] });
  const cache = new AltCache({ connection: conn });
  await cache.preload([ALT_A]);

  const altPubkey = ALT_A_PK;
  const vtx = {
    message: {
      staticAccountKeys: [],
      addressTableLookups: [{
        accountKey: altPubkey,
        writableIndexes: [99], // out of range
        readonlyIndexes: [0],
      }],
    },
  };

  const resolved = cache.resolve(vtx);
  assert.equal(resolved.length, 1, 'only the in-range readonly survives');
  assert.equal(resolved[0], KEY_1.toBase58());
});
