// SPDX-License-Identifier: MIT

import { EventEmitter } from 'node:events';
import { PublicKey } from '@solana/web3.js';

// ─── Solana Address Lookup Table format ─────────────────────────────────────
//
// On-chain account layout (after Solana docs):
//   Header (56 bytes):
//     0..4   discriminator (u32)
//     4..12  deactivation_slot (u64)
//     12..20 last_extended_slot (u64)
//     20..21 last_extended_slot_start_index (u8)
//     21..22 authority option tag (u8) — 0=none, 1=present
//     22..54 authority pubkey (only if tag=1; junk otherwise)
//     54..56 padding
//   Addresses: from byte 56, each 32 bytes
//   Total max: 56 + 256*32 = 8248 bytes
//
// We only care about the addresses — the header is opaque to lookup logic.

/** Size of the Address Lookup Table header in bytes. */
export const ALT_HEADER_SIZE = 56;

/** Size of a single Solana public key in bytes. */
export const PUBKEY_SIZE = 32;

/** Default `getMultipleAccountsInfo` batch size. The Solana RPC limit is 100. */
export const DEFAULT_BATCH_SIZE = 100;

/** Default RPC commitment used by `preload()` and lazy fetch. */
export const DEFAULT_COMMITMENT = 'confirmed';

/**
 * Parse the address list out of a raw ALT account buffer.
 *
 * @param {Buffer} data
 * @returns {PublicKey[] | null}
 */
function parseAltData(data) {
  if (!data || data.length < ALT_HEADER_SIZE) return null;
  const numAddrs = Math.floor((data.length - ALT_HEADER_SIZE) / PUBKEY_SIZE);
  const addrs = new Array(numAddrs);
  for (let i = 0; i < numAddrs; i++) {
    const off = ALT_HEADER_SIZE + i * PUBKEY_SIZE;
    addrs[i] = new PublicKey(data.slice(off, off + PUBKEY_SIZE));
  }
  return addrs;
}

// ─── Types ──────────────────────────────────────────────────────────────────

/**
 * @typedef {object} AltCacheOptions
 * @property {object} connection             A `@solana/web3.js` `Connection`-shaped object exposing `getMultipleAccountsInfo`.
 * @property {string} [commitment='confirmed'] RPC commitment used for both preload and lazy fetch.
 * @property {number} [batchSize=100]        Number of ALT accounts fetched per RPC call.
 */

/**
 * @typedef {object} AltCacheStats
 * @property {number} hits          `resolve()` calls that found every ALT in cache.
 * @property {number} misses        `resolve()` calls where at least one ALT was missing.
 * @property {number} lazyFetches   ALT accounts fetched in the background after a miss.
 * @property {number} preloaded     ALT accounts loaded successfully via `preload()`.
 * @property {number} errors        RPC errors encountered.
 * @property {number} cached        Current cache size (number of ALTs).
 */

// ─── AltCache ───────────────────────────────────────────────────────────────

/**
 * Cache for Solana Address Lookup Tables (ALTs) with **synchronous** resolve
 * for `VersionedTransaction.message`. The intended workflow is:
 *
 *   1. On startup, call `preload([altAddr, altAddr, ...])` for tables you
 *      already know about (one batched RPC call).
 *   2. For each incoming tx, call `resolve(vtx)`. Returns a string array of
 *      all account keys (static + loaded writable + loaded readonly), or
 *      `null` if some ALT was unknown.
 *   3. When `resolve()` returns null, a fire-and-forget RPC fetches the
 *      missing ALTs in the background. The next time the same ALT shows up,
 *      the cache will have it.
 *
 * In production (a Solana shred MEV bot watching ~6 pools), hit rate climbs
 * past 95% within a few minutes and stays there — ALT contents are extended
 * but rarely re-created.
 *
 * @example
 *   import { Connection } from '@solana/web3.js';
 *   import { AltCache } from '@solsonar/solana-alt-cache';
 *
 *   const connection = new Connection('https://your-rpc-url.com');
 *   const altCache = new AltCache({ connection });
 *
 *   altCache.on('preloaded', ({ count, total, durationMs }) => {
 *     console.log(`preloaded ${count}/${total} ALTs in ${durationMs}ms`);
 *   });
 *   altCache.on('error', (err) => console.error('[AltCache]', err.message));
 *
 *   await altCache.preload(KNOWN_ALT_ADDRESSES);
 *
 *   // hot path — synchronous, no RPC
 *   const allKeys = altCache.resolve(versionedTx);
 *   if (!allKeys) {
 *     // miss — lazy fetch already fired, skip this tx for now
 *     return;
 *   }
 *
 * @fires AltCache#preloaded   `({ count, total, durationMs })` — preload completed.
 * @fires AltCache#lazyFetched `({ addrs, count })` — background fetch added new ALTs.
 * @fires AltCache#error       `(err: Error)` — RPC error.
 */
export class AltCache extends EventEmitter {
  /** @param {AltCacheOptions} options */
  constructor(options) {
    super();
    if (!options || !options.connection) {
      throw new TypeError('AltCache: `connection` is required');
    }
    this.connection  = options.connection;
    this.commitment  = options.commitment ?? DEFAULT_COMMITMENT;
    this.batchSize   = options.batchSize  ?? DEFAULT_BATCH_SIZE;

    // Token-bucket rate limit on lazy fetches to avoid hammering RPC providers.
    // `maxRequestsPerSec` caps fire-and-forget fetches; over-budget calls are dropped
    // (next miss will retry naturally). Set to 0 / null to disable throttling.
    this.maxRequestsPerSec = options.maxRequestsPerSec ?? 9;
    /** @private */ this._tokens = this.maxRequestsPerSec || 0;
    /** @private */ this._lastRefill = Date.now();

    /** @private */ this._cache = new Map();      // base58 addr → PublicKey[]
    /** @private */ this._inFlight = new Set();   // currently fetching (dedup)
    /** @private */ this._stats = {
      hits: 0, misses: 0, lazyFetches: 0, preloaded: 0, errors: 0, throttled: 0,
    };
  }

  /** @private Refill token bucket since last call (max = maxRequestsPerSec). */
  _refillTokens() {
    if (!this.maxRequestsPerSec) return;
    const now = Date.now();
    const elapsed = (now - this._lastRefill) / 1000;
    if (elapsed <= 0) return;
    this._tokens = Math.min(
      this.maxRequestsPerSec,
      this._tokens + elapsed * this.maxRequestsPerSec,
    );
    this._lastRefill = now;
  }

  /**
   * Whether the cache contains entries for an ALT.
   * @param {string} addrStr  Base58.
   */
  has(addrStr) { return this._cache.has(addrStr); }

  /**
   * The address list for an ALT, or `undefined`.
   * @param {string} addrStr  Base58.
   * @returns {PublicKey[] | undefined}
   */
  get(addrStr) { return this._cache.get(addrStr); }

  /** Number of ALTs currently in cache. */
  size() { return this._cache.size; }

  /** @returns {AltCacheStats} */
  stats() { return { ...this._stats, cached: this._cache.size }; }

  /**
   * Bulk-load ALTs in batched RPC calls. Safe to call multiple times.
   *
   * @param {string[]} addrs  Base58 ALT addresses.
   */
  async preload(addrs) {
    if (!addrs || addrs.length === 0) return;
    const t0 = Date.now();
    let total = 0;
    for (let i = 0; i < addrs.length; i += this.batchSize) {
      const batch = addrs.slice(i, i + this.batchSize);
      try {
        const infos = await this.connection.getMultipleAccountsInfo(
          batch.map((a) => new PublicKey(a)),
          this.commitment,
        );
        for (let j = 0; j < batch.length; j++) {
          const addr = batch[j];
          const info = infos[j];
          if (!info) continue;
          const parsed = parseAltData(info.data);
          if (parsed) {
            this._cache.set(addr, parsed);
            total++;
          }
        }
      } catch (e) {
        this._stats.errors++;
        this.emit('error', e);
      }
    }
    this._stats.preloaded += total;
    this.emit('preloaded', { count: total, total: addrs.length, durationMs: Date.now() - t0 });
  }

  /**
   * Resolve every account key referenced by a `VersionedTransaction`.
   *
   * Returns the canonical key order: `[...staticAccountKeys,
   * ...loadedWritable from each ALT, ...loadedReadonly from each ALT]`. This
   * matches how the Solana runtime indexes accounts so it is safe to use the
   * returned array's positions to look up values referenced by
   * `instruction.accountKeyIndexes`.
   *
   * Returns `null` if any required ALT is uncached. In that case a fire-and-
   * forget fetch is scheduled so the next call has a chance of succeeding.
   *
   * @param {{ message: { staticAccountKeys: PublicKey[], addressTableLookups?: { accountKey: PublicKey, writableIndexes?: number[], readonlyIndexes?: number[] }[] } }} vtx
   * @returns {string[] | null}
   */
  resolve(vtx) {
    const message = vtx.message;
    const lookups = message.addressTableLookups || [];

    // Fast path: no ALT used at all.
    if (lookups.length === 0) {
      return message.staticAccountKeys.map((k) => k.toBase58());
    }

    const missing = [];
    const tables = [];
    for (const lookup of lookups) {
      const addr = lookup.accountKey.toBase58();
      const t = this._cache.get(addr);
      if (!t) missing.push(addr);
      else tables.push({ lookup, table: t });
    }

    if (missing.length > 0) {
      this._stats.misses++;
      this._lazyFetch(missing);
      return null;
    }
    this._stats.hits++;

    const staticKeys = message.staticAccountKeys.map((k) => k.toBase58());
    const loadedWritable = [];
    const loadedReadonly = [];
    for (const { lookup, table } of tables) {
      for (const idx of (lookup.writableIndexes ?? [])) {
        if (idx < table.length) loadedWritable.push(table[idx].toBase58());
      }
      for (const idx of (lookup.readonlyIndexes ?? [])) {
        if (idx < table.length) loadedReadonly.push(table[idx].toBase58());
      }
    }
    return [...staticKeys, ...loadedWritable, ...loadedReadonly];
  }

  /**
   * Fire-and-forget fetch for newly-seen ALTs. Deduplicates concurrent
   * requests for the same address.
   *
   * @private
   */
  _lazyFetch(addrs) {
    const toFetch = addrs.filter((a) => !this._inFlight.has(a));
    if (toFetch.length === 0) return;

    // Token-bucket throttle: drop the call if no token available. The fetch is
    // fire-and-forget anyway — next miss for the same ALT will retry.
    if (this.maxRequestsPerSec) {
      this._refillTokens();
      if (this._tokens < 1) {
        this._stats.throttled++;
        return;
      }
      this._tokens -= 1;
    }

    for (const a of toFetch) this._inFlight.add(a);

    this.connection
      .getMultipleAccountsInfo(toFetch.map((a) => new PublicKey(a)), this.commitment)
      .then((infos) => {
        let added = 0;
        for (let i = 0; i < toFetch.length; i++) {
          this._inFlight.delete(toFetch[i]);
          const info = infos[i];
          if (!info) continue;
          const parsed = parseAltData(info.data);
          if (parsed) {
            this._cache.set(toFetch[i], parsed);
            added++;
          }
        }
        this._stats.lazyFetches += added;
        if (added > 0) this.emit('lazyFetched', { addrs: toFetch, count: added });
      })
      .catch((e) => {
        this._stats.errors++;
        for (const a of toFetch) this._inFlight.delete(a);
        this.emit('error', e);
      });
  }
}
