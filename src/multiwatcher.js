import axios from 'axios';
import { logger } from './logger.js';
import { CABAL_WALLETS, TIER2_WALLETS, TIER3_WALLETS, getWallet } from './wallets.js';
import { WhaleWatcher } from './watcher.js';

// Poll intervals per tier
const POLL_INTERVALS = { 1: 2, 2: 5, 3: 15 }; // minutes

const DEX_PROGRAMS = new Set([
  'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8',
  'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
  'BSfD6SHZigAfDWSjzD5Q41jw8LmKwtmjskPH9XW1mrRW',
]);
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const LAMPORTS = 1_000_000_000;

export class MultiWatcher {
  constructor({ heliusApiKey, consensus, onSignal }) {
    this.heliusApiKey = heliusApiKey;
    this.consensus    = consensus;
    this.onSignal     = onSignal; // callback(move, walletMeta, consensusResult)

    this._seen      = new Set();
    this._cursors   = {}; // address → lastSignature
    this._lastPoll  = {}; // tier → lastPollTime
    this._watchers  = {}; // address → WhaleWatcher instance (for cabal)

    // Build per-wallet watcher for cabal (tier 1)
    CABAL_WALLETS.forEach(w => {
      this._watchers[w.address] = new WhaleWatcher({
        targetWallet: w.address, heliusApiKey,
      });
    });

    logger.info(`🐋 MultiWatcher: ${CABAL_WALLETS.length} cabal | ${TIER2_WALLETS.length} tier2 | ${TIER3_WALLETS.length} tier3`);
  }

  // ── Register Helius webhooks for all cabal wallets ────────────────────────

  async registerCabalWebhooks(baseUrl) {
    if (!baseUrl) return;
    for (const w of CABAL_WALLETS) {
      await this._watchers[w.address].registerWebhook(`${baseUrl}/webhook/${w.address}`);
      await sleep(500); // avoid rate limiting Helius
    }
  }

  // ── Handle incoming webhook (Helius sends to /webhook/:address) ───────────

  handleWebhook(address, transactions) {
    const walletMeta = getWallet(address);
    if (!walletMeta) return;

    const watcher = this._watchers[address];
    if (!watcher) return;

    const moves = watcher.parseWebhookPayload(transactions);
    for (const move of moves) {
      this._processMove(move, walletMeta);
    }
  }

  // ── Tiered poll loop — call this on a scheduler ───────────────────────────

  async pollTier(tier) {
    const wallets = tier === 1 ? CABAL_WALLETS : tier === 2 ? TIER2_WALLETS : TIER3_WALLETS;
    logger.info(`🔄 Polling tier ${tier} (${wallets.length} wallets)`);

    // Batch into groups of 5 to avoid hammering Helius
    for (let i = 0; i < wallets.length; i += 5) {
      const batch = wallets.slice(i, i + 5);
      await Promise.allSettled(batch.map(w => this._pollWallet(w)));
      if (i + 5 < wallets.length) await sleep(1000);
    }
  }

  async _pollWallet(walletMeta) {
    try {
      const { data: txs } = await axios.get(
        `https://api.helius.xyz/v0/addresses/${walletMeta.address}/transactions`,
        {
          params: {
            'api-key': this.heliusApiKey,
            limit: 5,
            type: 'SWAP',
            before: this._cursors[walletMeta.address] || undefined,
          },
          timeout: 10000,
        }
      );

      if (!txs?.length) return;
      this._cursors[walletMeta.address] = txs[0].signature;

      for (const tx of txs) {
        if (this._seen.has(tx.signature)) continue;
        this._seen.add(tx.signature);

        const move = this._decodeTx(tx, walletMeta.address);
        if (move) this._processMove(move, walletMeta);
      }

      if (this._seen.size > 2000) {
        const arr = [...this._seen];
        this._seen = new Set(arr.slice(-1000));
      }
    } catch (e) {
      if (e.response?.status !== 429) { // ignore rate limits silently
        logger.warn(`Poll failed ${walletMeta.name}: ${e.message}`);
      }
    }
  }

  _processMove(move, walletMeta) {
    const ageMin = (Date.now() - move.timestamp) / 60000;
    if (ageMin > 15) return; // ignore old txs

    logger.info(`📡 [T${walletMeta.tier}] ${walletMeta.name}: ${move.action} $${move.tokenSymbol} | ${move.solAmount?.toFixed(3)} SOL | ${ageMin.toFixed(1)}min ago`);

    // Feed into consensus engine
    const consensusResult = this.consensus.recordSignal({
      address:      walletMeta.address,
      tokenMint:    move.tokenMint,
      tokenSymbol:  move.tokenSymbol,
      action:       move.action,
      solAmount:    move.solAmount,
    });

    // Fire callback with move, wallet metadata, and any consensus result
    this.onSignal(move, walletMeta, consensusResult);
  }

  // Lightweight tx decoder (reuses logic from watcher.js)
  _decodeTx(tx, targetAddress) {
    try {
      const { signature, timestamp, tokenTransfers, nativeTransfers, type, source } = tx;
      const isDex = [type, source].some(v =>
        ['SWAP','JUPITER','RAYDIUM','ORCA','PUMP_FUN'].includes(v)
      );
      if (!isDex) return null;

      const nonSol = tokenTransfers?.find(t =>
        t.mint !== SOL_MINT &&
        (t.fromUserAccount === targetAddress || t.toUserAccount === targetAddress)
      );
      const solTransfer = tokenTransfers?.find(t =>
        t.mint === SOL_MINT &&
        (t.fromUserAccount === targetAddress || t.toUserAccount === targetAddress)
      );

      if (!nonSol) return null;

      const solNative = nativeTransfers?.find(t =>
        t.fromUserAccount === targetAddress || t.toUserAccount === targetAddress
      );
      const solAmount = Math.abs(solTransfer?.tokenAmount || (solNative?.amount || 0) / LAMPORTS);
      if (solAmount < 0.005) return null;

      const action = nonSol.toUserAccount === targetAddress ? 'BUY' : 'SELL';
      return {
        signature,
        timestamp:   (timestamp || Date.now() / 1000) * 1000,
        action,
        tokenMint:   nonSol.mint,
        tokenSymbol: (nonSol.tokenSymbol || nonSol.tokenName || 'UNKNOWN').toUpperCase(),
        tokenAmount: Math.abs(nonSol.tokenAmount || 0),
        solAmount,
        source:      source || 'unknown',
        ageMs:       Date.now() - (timestamp || Date.now() / 1000) * 1000,
      };
    } catch { return null; }
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
