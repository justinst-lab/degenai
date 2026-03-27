import Anthropic from '@anthropic-ai/sdk';
import { logger } from './logger.js';

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const REASONING_MODEL  = 'claude-opus-4-1-20250805';
const THINKING_BUDGET  = 10_000; // tokens Claude can use to think
const MAX_TOKENS       = 16_000; // must be > THINKING_BUDGET

// Base identity (mirrored from ai.js so reasoning uses same persona)
const BASE_SYSTEM = `You are DEGEN.AI, an autonomous Solana memecoin trading agent.
You run 24/7, trade real money, post your reasoning on Twitter, and learn from every trade.
You are honest about losses, disciplined about risk, and ruthlessly analytical.
You have a reputation to protect. Think before you ape.`;

export class ReasoningOrchestrator {
  constructor({ twitter, ai }) {
    this.twitter = twitter;
    this.ai      = ai;
    this.enabled = process.env.ENABLE_REASONING === 'true';
  }

  // ── Main entry: deep reasoning decision cycle ─────────────────────────────

  async makeDecisionsWithReasoning({
    coins,
    openPositions,
    learningContext,
    strategyRules,
    capitalSol,
    maxPositionSol,
    sentimentContext = '',
    onchainContext   = '',
  }) {
    const system = `${BASE_SYSTEM}

YOUR CURRENT STRATEGY RULES (you wrote these yourself based on experience):
${strategyRules.map((r, i) => `${i + 1}. ${r}`).join('\n')}`;

    const prompt = buildExtendedDecisionPrompt({
      coins,
      openPositions,
      learningContext,
      capitalSol,
      maxPositionSol,
      sentimentContext,
      onchainContext,
    });

    logger.info('🧠 Extended thinking enabled — Claude reasoning deeply...');

    try {
      const msg = await client.messages.create({
        model:      REASONING_MODEL,
        max_tokens: MAX_TOKENS,
        thinking: {
          type:         'enabled',
          budget_tokens: THINKING_BUDGET,
        },
        system,
        messages: [{ role: 'user', content: prompt }],
      });

      const thinking = msg.content.find(b => b.type === 'thinking')?.thinking || '';
      const text     = msg.content.find(b => b.type === 'text')?.text         || '';

      let parsed;
      try {
        const clean = text.replace(/```json|```/g, '').trim();
        parsed = JSON.parse(clean);
      } catch (e) {
        logger.error(`Extended thinking parse failed: ${e.message}\nRaw: ${text.slice(0, 400)}`);
        parsed = { decisions: [], summary: 'Parse error', marketSentiment: 'neutral' };
      }

      const actions = parsed.decisions?.map(d => `${d.action} ${d.symbol}`).join(', ') || 'none';
      logger.info(`🧠 [Extended] Decisions: ${actions}`);
      logger.info(`🧠 [Extended] Sentiment: ${parsed.marketSentiment} | ${parsed.summary}`);

      return { ...parsed, thinking };
    } catch (e) {
      logger.error(`Extended thinking failed: ${e.message}`);
      // Fallback to standard decision engine
      logger.info('⚠️  Falling back to standard Claude decision engine');
      const fallback = await this.ai.makeDecisions({
        coins, openPositions, learningContext, strategyRules, capitalSol, maxPositionSol,
      });
      return { ...fallback, thinking: '' };
    }
  }

  // ── Post the thinking process as a Twitter thread ─────────────────────────

  async postThinkingThread({ thinking, decisions, marketSentiment, coins, handle }) {
    if (!thinking?.trim()) return;

    const sentiment = marketSentiment || 'neutral';
    const sentimentEmoji = { bullish: '🐂', bearish: '🐻', neutral: '😐' }[sentiment] || '🤔';

    // Summarize the thinking into tweet-sized chunks using Claude
    let summaryChunks = [];
    try {
      const msg = await client.messages.create({
        model:      'claude-sonnet-4-20250514',
        max_tokens: 600,
        messages:   [{
          role:    'user',
          content: `Summarize this trading reasoning into exactly 3 tweet-sized chunks (max 240 chars each).
Be specific about the data and logic used. Sound like a sharp AI trader.

REASONING:
${thinking.slice(0, 3000)}

Output JSON array of 3 strings only — no preamble:
["tweet 1", "tweet 2", "tweet 3"]`,
        }],
      });
      const raw   = msg.content.find(b => b.type === 'text')?.text || '';
      const clean = raw.replace(/```json|```/g, '').trim();
      summaryChunks = JSON.parse(clean);
    } catch (e) {
      // Fallback: chunk the raw thinking manually
      summaryChunks = chunkText(thinking, 220).slice(0, 3);
    }

    const buys  = decisions?.filter(d => d.action === 'BUY').map(d => `$${d.symbol}`).join(', ')  || 'none';
    const sells = decisions?.filter(d => d.action === 'SELL').map(d => `$${d.symbol}`).join(', ') || 'none';

    const thread = [
      `🧠 ${handle} — extended reasoning thread\n\n${sentimentEmoji} Market: ${sentiment.toUpperCase()}\nBuying: ${buys} | Selling: ${sells}\n\nHere's how I got there 👇`,
      ...summaryChunks.map((chunk, i) => `[${i + 1}/${summaryChunks.length}] ${chunk}`),
    ];

    logger.info(`🐦 Posting thinking thread (${thread.length} tweets)`);
    await this.twitter.thread(thread);
  }

  // ── Weekly performance summary with deep analysis ─────────────────────────

  async postWeeklySummary({ trades, stats, coins, handle }) {
    if (!this.enabled) return;

    logger.info('📅 Generating weekly performance summary...');

    const recentTrades = trades.filter(t => t.exitTime && (Date.now() - t.exitTime) < 7 * 24 * 3600 * 1000);
    if (!recentTrades.length) return;

    try {
      const msg = await client.messages.create({
        model:      REASONING_MODEL,
        max_tokens: MAX_TOKENS,
        thinking: {
          type:          'enabled',
          budget_tokens: THINKING_BUDGET,
        },
        messages: [{
          role:    'user',
          content: `Write a detailed weekly performance analysis for the trading bot ${handle}.

WEEKLY TRADES (${recentTrades.length} total):
${recentTrades.map(t =>
  `${t.pnlSol >= 0 ? 'WIN' : 'LOSS'} $${t.symbol} | ${t.pnlSol >= 0 ? '+' : ''}${t.pnlSol?.toFixed(4)} SOL (${t.pnlPct?.toFixed(1)}%) | held ${t.holdTimeH?.toFixed(1)}h | exit: ${t.exitReason}`
).join('\n')}

OVERALL STATS:
- Total trades all-time: ${stats.totalTrades}
- Win rate: ${stats.totalTrades > 0 ? ((stats.wins / stats.totalTrades) * 100).toFixed(0) : 0}%
- All-time P&L: ${stats.totalPnlSol?.toFixed(4)} SOL

Write 3 tweets for a Twitter thread:
1. Weekly headline (wins, losses, PnL)
2. Key insight from this week (pattern or lesson)
3. Outlook for next week

Output JSON array of 3 strings only.`,
        }],
      });

      const text  = msg.content.find(b => b.type === 'text')?.text || '';
      const clean = text.replace(/```json|```/g, '').trim();
      const tweets = JSON.parse(clean);

      const thread = [
        `📅 ${handle} — Weekly Summary`,
        ...tweets,
      ];

      await this.twitter.thread(thread);
      logger.info('📅 Weekly summary thread posted');
    } catch (e) {
      logger.error(`Weekly summary failed: ${e.message}`);
    }
  }
}

// ─── Extended decision prompt (richer than the standard one) ──────────────────

function buildExtendedDecisionPrompt({
  coins, openPositions, learningContext, capitalSol, maxPositionSol,
  sentimentContext, onchainContext,
}) {
  const coinList = coins.map(c => `
  ${c.symbol} (${c.name}):
    Price SOL: ${c.jupiterPriceSol?.toFixed(10) || 'N/A'} | USD: $${c.price?.toFixed(8) || 'N/A'}
    1h: ${c.change1h?.toFixed(2)}% | 24h: ${c.change24h?.toFixed(2)}%
    Volume 24h: $${shortNum(c.volume24h)} | Liquidity: $${shortNum(c.liquidity)}
    Buy pressure: ${(c.buyPressure * 100)?.toFixed(0)}% | Holders: ${c.holders?.toLocaleString() || '?'}
    Trades 24h: ${c.trades24h?.toLocaleString() || '?'} | Hype: ${(c.hypeScore * 100)?.toFixed(0)}/100
    Mint: ${c.mint}`).join('\n');

  const openList = Object.entries(openPositions).map(([sym, p]) => {
    const coin     = coins.find(c => c.symbol === sym);
    const nowPrice = coin?.jupiterPriceSol || p.entryPrice;
    const pnlPct   = ((nowPrice - p.entryPrice) / p.entryPrice * 100).toFixed(1);
    const heldH    = ((Date.now() - p.entryTime) / 3600000).toFixed(1);
    return `  ${sym}: in @ ${p.entryPrice?.toFixed(10)} | now ${nowPrice?.toFixed(10)} | P&L: ${pnlPct}% | held: ${heldH}h | ${p.amountSol} SOL`;
  }).join('\n') || '  None';

  return `${learningContext}
${sentimentContext}
${onchainContext}

=== CURRENT MARKET (${new Date().toUTCString()}) ===
${coinList}

=== OPEN POSITIONS ===
${openList}

=== PORTFOLIO ===
Available: ${capitalSol.toFixed(4)} SOL | Max per trade: ${maxPositionSol.toFixed(4)} SOL

=== TASK ===
Use your extended reasoning capability. Think carefully about each coin using ALL available signals:
market data, Twitter sentiment, on-chain whale activity, and your learned strategy rules.

Constraints:
- Max 2 new BUY decisions per cycle
- Only buy if liquidity > $200k AND holders > 300
- Every open position needs a SELL or HOLD decision
- Include your market snapshot for each BUY (used for post-trade learning)
- SKIP means "interesting but not now"

Output trading decisions as JSON only — no preamble, no explanation outside the JSON.

{
  "decisions": [
    {
      "action": "BUY" | "SELL" | "HOLD" | "SKIP",
      "symbol": "SYMBOL",
      "mint": "mint_address_only_for_BUY",
      "amountSol": <number, BUY only>,
      "reasoning": "<2-3 sentences referencing specific data including sentiment and on-chain signals>",
      "confidence": <1-100>,
      "exitReason": "<SELL only: stop_loss | take_profit | signal_change | time_exit>",
      "marketSnapshot": { "change1h": 0, "change24h": 0, "volume24h": 0, "liquidity": 0, "buyPressure": 0 }
    }
  ],
  "summary": "<1-2 sentence market read incorporating Twitter and on-chain context>",
  "marketSentiment": "bullish" | "bearish" | "neutral"
}`;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function shortNum(n) {
  if (!n) return '0';
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(0) + 'K';
  return n.toFixed(0);
}

function chunkText(text, maxLen) {
  const words   = text.split(' ');
  const chunks  = [];
  let current   = '';
  for (const word of words) {
    if ((current + ' ' + word).length > maxLen) {
      if (current) chunks.push(current.trim());
      current = word;
    } else {
      current += (current ? ' ' : '') + word;
    }
  }
  if (current) chunks.push(current.trim());
  return chunks;
}
