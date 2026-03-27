import axios from 'axios';
import { logger } from './logger.js';

const HELIUS_BASE = 'https://api.helius.xyz/v0';
const DAS_BASE    = 'https://mainnet.helius-rpc.com';

export class OnChainScanner {
  constructor({ heliusApiKey }) {
    this.apiKey  = heliusApiKey || '';
    this.enabled = !!heliusApiKey;
    this.cache   = new Map(); // mint -> { data, updatedAt }
  }

  // ── Token holders: concentration check ───────────────────────────────────

  async getHolderConcentration(mint) {
    if (!this.enabled) return null;
    try {
      // DAS getTokenAccounts — returns holders list
      const res = await axios.post(
        `${DAS_BASE}/?api-key=${this.apiKey}`,
        {
          jsonrpc: '2.0',
          id:      'holder-check',
          method:  'getTokenAccounts',
          params:  { mint, limit: 20, page: 1 },
        },
        { timeout: 10_000 }
      );
      const accounts = res.data?.result?.token_accounts || [];
      if (!accounts.length) return null;

      const total = accounts.reduce((sum, a) => sum + (a.amount || 0), 0);
      const top10 = accounts.slice(0, 10).reduce((sum, a) => sum + (a.amount || 0), 0);
      const concentrationPct = total > 0 ? (top10 / total) * 100 : 0;

      return {
        totalHolders:      accounts.length,  // note: limited to 20 from this call
        top10Pct:          concentrationPct,
        isConcentrated:    concentrationPct > 50,
        rugRisk:           concentrationPct > 70 ? 'HIGH' : concentrationPct > 50 ? 'MEDIUM' : 'LOW',
      };
    } catch (e) {
      logger.debug(`Holder concentration check failed for ${mint}: ${e.message}`);
      return null;
    }
  }

  // ── Recent large transactions (whale detector) ────────────────────────────

  async getWhaleActivity(mint) {
    if (!this.enabled) return null;
    try {
      // Fetch recent enriched transactions for this token's mint address
      const res = await axios.get(
        `${HELIUS_BASE}/addresses/${mint}/transactions`,
        {
          params: { 'api-key': this.apiKey, limit: 25, type: 'SWAP' },
          timeout: 10_000,
        }
      );
      const txs = res.data || [];
      if (!txs.length) return null;

      let buySol = 0, sellSol = 0, largeMovers = 0;
      const WHALE_THRESHOLD_SOL = 10;

      for (const tx of txs) {
        const native = tx.nativeTransfers || [];
        for (const t of native) {
          const sol = (t.amount || 0) / 1e9;
          if (sol >= WHALE_THRESHOLD_SOL) largeMovers++;
        }
        // tokenTransfers give direction
        const tokens = tx.tokenTransfers || [];
        for (const t of tokens) {
          if (t.mint === mint) {
            const sol = Math.abs((t.tokenAmount || 0) * (t.tokenStandard === 'Fungible' ? 1 : 0));
            if (tx.type === 'SWAP') {
              // Crude: if fee payer is source of native SOL → buy
              const senderNative = native.find(n => n.fromUserAccount === tx.feePayer);
              if (senderNative) buySol += (senderNative.amount || 0) / 1e9;
              else                sellSol += sol;
            }
          }
        }
      }

      const netFlow = buySol - sellSol;
      return {
        recentTxCount:  txs.length,
        largeMoverCount: largeMovers,
        estimatedBuySol: buySol,
        estimatedSellSol: sellSol,
        netFlowSol:     netFlow,
        signal:         netFlow > 5 ? 'ACCUMULATION' : netFlow < -5 ? 'DISTRIBUTION' : 'NEUTRAL',
      };
    } catch (e) {
      logger.debug(`Whale activity check failed for ${mint}: ${e.message}`);
      return null;
    }
  }

  // ── Scan multiple coins at once ────────────────────────────────────────────

  async scanCoins(coins) {
    if (!this.enabled || !coins.length) return {};

    const now = Date.now();
    const results = {};

    // Use 10-min cache
    const toFetch = coins.filter(c => {
      const cached = this.cache.get(c.mint);
      return !cached || (now - cached.updatedAt) > 10 * 60 * 1000;
    });

    logger.info(`⛓️  Scanning on-chain data for ${toFetch.length} coins`);

    await Promise.allSettled(
      toFetch.map(async coin => {
        const [holders, whales] = await Promise.all([
          this.getHolderConcentration(coin.mint),
          this.getWhaleActivity(coin.mint),
        ]);
        const data = {
          mint:        coin.mint,
          symbol:      coin.symbol,
          holders,
          whales,
          updatedAt:   Date.now(),
        };
        this.cache.set(coin.mint, data);
        results[coin.symbol] = data;
      })
    );

    // Merge cached values for coins not re-fetched
    for (const coin of coins) {
      if (!results[coin.symbol]) {
        const c = this.cache.get(coin.mint);
        if (c) results[coin.symbol] = c;
      }
    }

    return results;
  }

  // ── Build a context string for Claude's decision prompt ───────────────────

  buildContext(onchainMap) {
    if (!onchainMap || !Object.keys(onchainMap).length) return '';

    const lines = Object.entries(onchainMap).map(([sym, d]) => {
      const parts = [];
      if (d.whales?.signal)       parts.push(`whales=${d.whales.signal}`);
      if (d.holders?.rugRisk)     parts.push(`concentration=${d.holders.rugRisk}-risk`);
      if (d.whales?.largeMoverCount != null)
        parts.push(`large_movers=${d.whales.largeMoverCount}`);
      return `  $${sym}: ${parts.join(' | ') || 'no data'}`;
    });

    return `\n=== ON-CHAIN SIGNALS ===\n${lines.join('\n')}\n`;
  }
}
