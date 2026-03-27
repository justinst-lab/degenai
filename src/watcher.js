import axios from 'axios';
import { logger } from './logger.js';

// ─── Known DEX program IDs on Solana ─────────────────────────────────────────
const DEX_PROGRAMS = new Set([
  'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',  // Jupiter v6
  'JUP4Fb2cqiRUcaTHdrPC8h2gNsA2ETXiPDD33WcGuJB',  // Jupiter v4
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8', // Raydium AMM
  'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK', // Raydium CLMM
  'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',  // Orca Whirlpool
  '9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP', // Orca v1
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',  // Pump.fun
  'BSfD6SHZigAfDWSjzD5Q41jw8LmKwtmjskPH9XW1mrRW', // Pump.fun AMM
]);

const SOL_MINT   = 'So11111111111111111111111111111111111111112';
const WSOL_MINT  = 'So11111111111111111111111111111111111111112';

export class WhaleWatcher {
  constructor({ targetWallet, heliusApiKey }) {
    this.target       = targetWallet;
    this.heliusApiKey = heliusApiKey;
    this.baseUrl      = `https://api.helius.xyz/v0`;
    this.lastSeenSig  = null;  // tracks where we left off polling
    this._seenSigs    = new Set(); // dedup guard
  }

  // ── Register a Helius webhook (call once on startup) ─────────────────────

  async registerWebhook(webhookUrl) {
    try {
      // Check existing webhooks first to avoid duplicates
      const { data: existing } = await axios.get(
        `${this.baseUrl}/webhooks?api-key=${this.heliusApiKey}`,
        { timeout: 10000 }
      );

      const alreadyExists = existing?.find(w =>
        w.accountAddresses?.includes(this.target) &&
        w.webhookURL === webhookUrl
      );

      if (alreadyExists) {
        logger.info(`🪝 Webhook already registered: ${alreadyExists.webhookID}`);
        return alreadyExists.webhookID;
      }

      const { data } = await axios.post(
        `${this.baseUrl}/webhooks?api-key=${this.heliusApiKey}`,
        {
          webhookURL:       webhookUrl,
          accountAddresses: [this.target],
          transactionTypes: ['SWAP'],
          webhookType:      'enhanced',
        },
        { timeout: 10000 }
      );

      logger.info(`🪝 Helius webhook registered: ${data.webhookID}`);
      logger.info(`   Watching: ${this.target}`);
      return data.webhookID;

    } catch (e) {
      logger.warn(`Webhook registration failed: ${e.message} — falling back to polling`);
      return null;
    }
  }

  // ── Parse incoming Helius webhook payload ─────────────────────────────────

  parseWebhookPayload(transactions) {
    const moves = [];
    for (const tx of transactions) {
      const move = this._decodeTx(tx);
      if (move && !this._seenSigs.has(tx.signature)) {
        this._seenSigs.add(tx.signature);
        moves.push(move);
      }
    }
    return moves;
  }

  // ── Fallback: poll recent transactions when webhook isn't available ───────

  async pollRecent() {
    try {
      const { data: txs } = await axios.get(
        `${this.baseUrl}/addresses/${this.target}/transactions`,
        {
          params: {
            'api-key': this.heliusApiKey,
            limit: 10,
            type: 'SWAP',
            before: this.lastSeenSig || undefined,
          },
          timeout: 12000,
        }
      );

      if (!txs?.length) return [];

      // Update cursor
      this.lastSeenSig = txs[0].signature;

      const moves = [];
      for (const tx of txs) {
        if (this._seenSigs.has(tx.signature)) continue;
        this._seenSigs.add(tx.signature);
        const move = this._decodeTx(tx);
        if (move) moves.push(move);
      }

      // Keep seen set bounded
      if (this._seenSigs.size > 500) {
        const arr = [...this._seenSigs];
        this._seenSigs = new Set(arr.slice(-250));
      }

      return moves;

    } catch (e) {
      logger.error(`Whale poll failed: ${e.message}`);
      return [];
    }
  }

  // ── Fetch and analyse full historical trades for context ─────────────────

  async getHistoricalTrades(limit = 50) {
    try {
      const { data: txs } = await axios.get(
        `${this.baseUrl}/addresses/${this.target}/transactions`,
        {
          params: { 'api-key': this.heliusApiKey, limit, type: 'SWAP' },
          timeout: 15000,
        }
      );

      if (!txs?.length) return [];

      const trades = txs
        .map(tx => this._decodeTx(tx))
        .filter(Boolean);

      logger.info(`📜 Loaded ${trades.length} historical whale trades`);
      return trades;

    } catch (e) {
      logger.error(`Historical fetch failed: ${e.message}`);
      return [];
    }
  }

  // ── Core TX decoder ───────────────────────────────────────────────────────

  _decodeTx(tx) {
    try {
      // Helius enhanced transactions have tokenTransfers and nativeTransfers
      const { signature, timestamp, tokenTransfers, nativeTransfers,
              accountData, instructions, type, source } = tx;

      // Must be a swap involving our target
      if (type !== 'SWAP' && source !== 'JUPITER' && source !== 'RAYDIUM'
          && source !== 'ORCA' && source !== 'PUMP_FUN') {
        // Try to infer from instructions
        const isDex = instructions?.some(i => DEX_PROGRAMS.has(i.programId));
        if (!isDex) return null;
      }

      // Find SOL flow for the target wallet
      const solTransfer = nativeTransfers?.find(t =>
        t.fromUserAccount === this.target || t.toUserAccount === this.target
      );

      // Find token flow for the target wallet
      const relevantTokenTransfers = tokenTransfers?.filter(t =>
        t.fromUserAccount === this.target || t.toUserAccount === this.target
      ) || [];

      if (!relevantTokenTransfers.length && !solTransfer) return null;

      // Determine direction and token
      // BUY: SOL leaves wallet, token arrives
      // SELL: token leaves wallet, SOL arrives

      let action, tokenMint, tokenSymbol, tokenAmount, solAmount;

      // Look for non-SOL token
      const nonSolTransfer = relevantTokenTransfers.find(t =>
        t.mint !== SOL_MINT && t.mint !== WSOL_MINT
      );
      const solTokenTransfer = relevantTokenTransfers.find(t =>
        t.mint === SOL_MINT || t.mint === WSOL_MINT
      );

      if (nonSolTransfer) {
        tokenMint   = nonSolTransfer.mint;
        tokenSymbol = nonSolTransfer.tokenSymbol || nonSolTransfer.tokenName || 'UNKNOWN';
        tokenAmount = Math.abs(nonSolTransfer.tokenAmount || 0);

        // If token is coming TO the target wallet → BUY
        if (nonSolTransfer.toUserAccount === this.target) {
          action = 'BUY';
          solAmount = Math.abs(solTokenTransfer?.tokenAmount || solTransfer?.amount / 1e9 || 0);
        } else {
          action = 'SELL';
          solAmount = Math.abs(solTokenTransfer?.tokenAmount || solTransfer?.amount / 1e9 || 0);
        }
      } else if (solTransfer) {
        // Pure SOL transfer — not a token swap, skip
        return null;
      } else {
        return null;
      }

      // Filter out dust / noise
      if (solAmount < 0.01) return null;

      const move = {
        signature,
        timestamp:    timestamp * 1000 || Date.now(),
        action,
        tokenMint,
        tokenSymbol:  tokenSymbol.toUpperCase(),
        tokenAmount,
        solAmount,
        source:       source || 'unknown',
        walletAddress: this.target,
        ageMs:        Date.now() - (timestamp * 1000 || Date.now()),
      };

      logger.info(`🐋 Whale ${action}: ${tokenSymbol} | ${solAmount.toFixed(4)} SOL | sig: ${signature.slice(0, 8)}...`);
      return move;

    } catch (e) {
      logger.warn(`TX decode error: ${e.message}`);
      return null;
    }
  }

  // ── Summarise historical trades for Claude context ────────────────────────

  summariseHistory(trades) {
    if (!trades.length) return 'No historical data available yet.';

    const buys  = trades.filter(t => t.action === 'BUY');
    const sells = trades.filter(t => t.action === 'SELL');

    // Coins they've traded most
    const coinCounts = {};
    trades.forEach(t => {
      coinCounts[t.tokenSymbol] = (coinCounts[t.tokenSymbol] || 0) + 1;
    });
    const topCoins = Object.entries(coinCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([sym, n]) => `${sym}(${n}x)`)
      .join(', ');

    const avgBuySol  = buys.reduce((s, t) => s + t.solAmount, 0) / (buys.length || 1);
    const avgSellSol = sells.reduce((s, t) => s + t.solAmount, 0) / (sells.length || 1);

    // Recent 10 moves
    const recent = trades.slice(0, 10).map(t =>
      `  ${t.action} ${t.tokenSymbol} ${t.solAmount.toFixed(3)} SOL (${new Date(t.timestamp).toLocaleString()})`
    ).join('\n');

    return `Whale wallet: ${this.target.slice(0, 8)}...
Total swaps analysed: ${trades.length} | Buys: ${buys.length} | Sells: ${sells.length}
Avg buy size: ${avgBuySol.toFixed(3)} SOL | Avg sell size: ${avgSellSol.toFixed(3)} SOL
Most traded: ${topCoins}
Recent moves:
${recent}`;
  }
}
