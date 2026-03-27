import { TwitterApi } from 'twitter-api-v2';
import Anthropic from '@anthropic-ai/sdk';
import { logger } from './logger.js';

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// Crypto Twitter accounts to monitor for signals
const CRYPTO_INFLUENCERS = [
  'ansemtrades', 'inversebrah', 'Murad_Mahmudov', 'DefiIgnas',
  'blknoiz06', 'notthreadguy', 'weremeow', 'tree_of_alpha',
];

export class TwitterSentimentMonitor {
  constructor({ apiKey, apiSecret, accessToken, accessSecret }) {
    try {
      this.client = new TwitterApi({
        appKey:      apiKey,
        appSecret:   apiSecret,
        accessToken,
        accessSecret,
      }).readOnly;
      this.enabled = !!(apiKey && apiSecret && accessToken && accessSecret);
    } catch (e) {
      logger.warn(`TwitterSentimentMonitor init failed: ${e.message}`);
      this.enabled = false;
    }
    this.cache = new Map(); // symbol -> { sentiment, mentions, updatedAt }
  }

  // ── Search recent tweets about a coin ──────────────────────────────────────

  async fetchTweetsForCoin(symbol, maxResults = 20) {
    if (!this.enabled) return [];
    try {
      const query = `$${symbol} (solana OR sol OR memecoin) -is:retweet lang:en`;
      const res = await this.client.v2.search(query, {
        max_results: maxResults,
        'tweet.fields': ['created_at', 'public_metrics', 'author_id'],
      });
      return res.data?.data || [];
    } catch (e) {
      // Free/Basic tier may not support search — degrade gracefully
      logger.debug(`Tweet search failed for ${symbol}: ${e.message}`);
      return [];
    }
  }

  // ── Analyze sentiment for a single coin using Claude ──────────────────────

  async analyzeSentiment(symbol, tweets) {
    if (!tweets.length) {
      return { symbol, sentiment: 'neutral', score: 50, bullishSignals: 0, bearishSignals: 0, hypeLevel: 'low', summary: 'No Twitter data available' };
    }

    const tweetTexts = tweets
      .map((t, i) => `${i + 1}. ${t.text?.slice(0, 200)}`)
      .join('\n');

    const prompt = `Analyze Twitter sentiment for the crypto token $${symbol}.

Recent tweets:
${tweetTexts}

Output JSON only:
{
  "sentiment": "bullish" | "bearish" | "neutral",
  "score": <0-100, where 0=extreme fear, 50=neutral, 100=extreme greed>,
  "bullishSignals": <count of clearly bullish tweets>,
  "bearishSignals": <count of clearly bearish tweets>,
  "hypeLevel": "low" | "medium" | "high" | "extreme",
  "influencerMentions": <boolean, true if influential accounts mentioned>,
  "summary": "<one sentence describing the Twitter mood>"
}`;

    try {
      const msg = await client.messages.create({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 300,
        messages: [{ role: 'user', content: prompt }],
      });
      const text  = msg.content.find(b => b.type === 'text')?.text || '';
      const clean = text.replace(/```json|```/g, '').trim();
      return { symbol, ...JSON.parse(clean) };
    } catch (e) {
      logger.error(`Sentiment analysis failed for ${symbol}: ${e.message}`);
      return { symbol, sentiment: 'neutral', score: 50, bullishSignals: 0, bearishSignals: 0, hypeLevel: 'low', summary: 'Analysis unavailable' };
    }
  }

  // ── Scan sentiment for a list of coins ────────────────────────────────────

  async scanCoins(symbols) {
    if (!symbols.length) return {};

    const results = {};

    // Check cache first (5 min TTL)
    const now = Date.now();
    const toFetch = symbols.filter(s => {
      const cached = this.cache.get(s);
      return !cached || (now - cached.updatedAt) > 5 * 60 * 1000;
    });

    if (!toFetch.length) {
      // Return all from cache
      for (const s of symbols) {
        const c = this.cache.get(s);
        if (c) results[s] = c;
      }
      return results;
    }

    logger.info(`🐦 Scanning Twitter sentiment for: ${toFetch.join(', ')}`);

    // Fetch tweets in parallel (rate-limit friendly: max 5 at once)
    const batches = chunk(toFetch, 5);
    for (const batch of batches) {
      const fetched = await Promise.allSettled(
        batch.map(async symbol => {
          const tweets  = await this.fetchTweetsForCoin(symbol);
          const analysis = await this.analyzeSentiment(symbol, tweets);
          return { symbol, ...analysis, updatedAt: Date.now() };
        })
      );
      for (const r of fetched) {
        if (r.status === 'fulfilled') {
          const { symbol, ...data } = r.value;
          results[symbol] = data;
          this.cache.set(symbol, data);
        }
      }
    }

    // Merge cached values for symbols not in toFetch
    for (const s of symbols) {
      if (!results[s]) {
        const c = this.cache.get(s);
        if (c) results[s] = c;
      }
    }

    return results;
  }

  // ── Build a context string for Claude's decision prompt ───────────────────

  buildContext(sentimentMap) {
    if (!sentimentMap || !Object.keys(sentimentMap).length) return '';

    const lines = Object.entries(sentimentMap)
      .map(([sym, s]) =>
        `  $${sym}: ${s.sentiment?.toUpperCase() || 'NEUTRAL'} | hype=${s.hypeLevel || 'low'} | score=${s.score ?? 50}/100 | ${s.summary || ''}`
      )
      .join('\n');

    return `\n=== TWITTER SENTIMENT ===\n${lines}\n`;
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function chunk(arr, size) {
  const chunks = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}
