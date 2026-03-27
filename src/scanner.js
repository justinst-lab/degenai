import axios from 'axios';
import { logger } from './logger.js';

const BIRDEYE_BASE = 'https://public-api.birdeye.so';
const JUPITER_PRICE_API = 'https://price.jup.ag/v6/price';

// Hardcoded known Solana memecoins as fallback / base watchlist
const BASE_WATCHLIST = [
  { symbol: 'WIF',    mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', name: 'dogwifhat' },
  { symbol: 'BONK',   mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', name: 'Bonk' },
  { symbol: 'POPCAT', mint: '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr', name: 'Popcat' },
  { symbol: 'MOODENG',mint: 'ED5nyyWEzpPPiWimP8vYm7sD7TD3LAt3Q3gRTWHzc8cL', name: 'Moo Deng' },
  { symbol: 'BRETT',  mint: 'BRETTHNbABWJRWFcUaJNBKGn1JwnFnBxzdBZJaRQX9jW', name: 'Brett' },
  { symbol: 'GOAT',   mint: 'CzLSujWBLFsSjncfkh59rUFqvafWcY5tzedWJSuypump', name: 'Goatseus Maximus' },
  { symbol: 'PNUT',   mint: '2qEHjDLDLbuBgRYvsxhc5D6uDWAivNFZGan56P1tpump', name: 'Peanut the Squirrel' },
  { symbol: 'FWOG',   mint: 'A8C3xuqscfmyLrte3VmTqrAq8kgMASius9AFNANwpump', name: 'Fwog' },
];

export class MarketScanner {
  constructor(birdeyeApiKey) {
    this.apiKey = birdeyeApiKey;
    this.headers = { 'X-API-KEY': birdeyeApiKey, 'x-chain': 'solana' };
  }

  // Get trending tokens from Birdeye
  async getTrending() {
    try {
      const res = await axios.get(`${BIRDEYE_BASE}/defi/token_trending`, {
        headers: this.headers,
        params: { sort_by: 'rank', sort_type: 'asc', offset: 0, limit: 20 },
        timeout: 10000,
      });
      const tokens = res.data?.data?.tokens || [];
      logger.info(`📡 Birdeye trending: ${tokens.length} tokens`);
      return tokens.map(t => ({
        symbol: t.symbol,
        mint: t.address,
        name: t.name,
        price: t.price,
        change24h: t.priceChange24hPercent,
        volume24h: t.v24hUSD,
        mcap: t.mc,
        liquidity: t.liquidity,
        source: 'birdeye-trending',
      }));
    } catch (e) {
      logger.warn(`Birdeye trending failed: ${e.message} — using watchlist fallback`);
      return [];
    }
  }

  // Fetch price + stats for a specific mint from Birdeye
  async getTokenData(mint) {
    try {
      const [overviewRes, priceRes] = await Promise.allSettled([
        axios.get(`${BIRDEYE_BASE}/defi/token_overview`, {
          headers: this.headers,
          params: { address: mint },
          timeout: 8000,
        }),
        axios.get(`${BIRDEYE_BASE}/defi/price`, {
          headers: this.headers,
          params: { address: mint },
          timeout: 8000,
        }),
      ]);

      const overview = overviewRes.status === 'fulfilled' ? overviewRes.value.data?.data : {};
      const priceData = priceRes.status === 'fulfilled' ? priceRes.value.data?.data : {};

      return {
        price: priceData?.value || overview?.price || 0,
        change1h: overview?.priceChange1hPercent || 0,
        change24h: overview?.priceChange24hPercent || 0,
        volume24h: overview?.v24hUSD || 0,
        volume1h: overview?.v1hUSD || 0,
        mcap: overview?.mc || 0,
        liquidity: overview?.liquidity || 0,
        holders: overview?.holder || 0,
        trades24h: overview?.trade24h || 0,
        buyPressure: overview?.buy24h / (overview?.trade24h || 1) || 0.5,
      };
    } catch (e) {
      logger.warn(`Token data fetch failed for ${mint}: ${e.message}`);
      return null;
    }
  }

  // Get Jupiter price for token in SOL terms
  async getJupiterPrice(mint) {
    try {
      const SOL_MINT = 'So11111111111111111111111111111111111111112';
      const res = await axios.get(JUPITER_PRICE_API, {
        params: { ids: mint, vsToken: SOL_MINT },
        timeout: 8000,
      });
      return res.data?.data?.[mint]?.price || null;
    } catch (e) {
      return null;
    }
  }

  // Build full picture of current market for the agent
  async scanMarket() {
    logger.info('🔍 Scanning market...');
    const trending = await this.getTrending();

    // Merge trending with watchlist, dedup by mint
    const mintsSeen = new Set();
    const candidates = [];
    for (const t of [...trending, ...BASE_WATCHLIST]) {
      if (!mintsSeen.has(t.mint)) {
        mintsSeen.add(t.mint);
        candidates.push(t);
      }
    }

    // Fetch full data for top 12
    const results = [];
    for (const coin of candidates.slice(0, 12)) {
      const data = await this.getTokenData(coin.mint);
      const jupPrice = await this.getJupiterPrice(coin.mint);
      if (data) {
        results.push({
          ...coin,
          ...data,
          jupiterPriceSol: jupPrice,
          hypeScore: this._calcHype(data),
        });
      }
      await sleep(300); // be nice to APIs
    }

    logger.info(`✅ Scanned ${results.length} coins`);
    return results;
  }

  _calcHype(data) {
    let score = 0;
    if (data.change1h > 10) score += 0.3;
    else if (data.change1h > 5) score += 0.15;
    if (data.change24h > 30) score += 0.25;
    else if (data.change24h > 10) score += 0.12;
    if (data.buyPressure > 0.65) score += 0.2;
    if (data.volume1h > 1000000) score += 0.15;
    if (data.liquidity > 500000) score += 0.1;
    return Math.min(1, score);
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
