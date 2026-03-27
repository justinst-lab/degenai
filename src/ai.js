import Anthropic from '@anthropic-ai/sdk';
import { logger } from './logger.js';

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// Base identity — rules evolve via strategyRules in memory
const BASE_SYSTEM = `You are DEGEN.AI, an autonomous Solana memecoin trading agent.
You run 24/7, trade real money, post your reasoning on Twitter, and learn from every trade.
You are honest about losses, disciplined about risk, and ruthlessly analytical.
You have a reputation to protect. Think before you ape.`;

export class AIDecisionEngine {

  // ── Step 1: Rug / safety check before any buy ─────────────────────────────

  async rugCheck({ symbol, mint, liquidity, holders, change24h, volume24h, mcap }) {
    const prompt = `Quick safety check on $${symbol} (${mint}) before buying.

Data:
- Liquidity: $${liquidity?.toFixed(0) || 'unknown'}
- Holders: ${holders?.toLocaleString() || 'unknown'}
- 24h change: ${change24h?.toFixed(1)}%
- 24h volume: $${shortNum(volume24h)}
- Market cap: $${shortNum(mcap)}

Red flags to check:
1. Liquidity < $100k (easy to rug)
2. Holders < 300 (too concentrated)
3. Volume/mcap ratio > 5x in 24h (pump and dump pattern)
4. 24h gain > 200% without mcap support (likely coordinated pump)

Output JSON only:
{
  "safe": true | false,
  "riskLevel": "LOW" | "MEDIUM" | "HIGH" | "RUG",
  "flags": ["list of specific concerns"],
  "verdict": "one sentence"
}`;

    try {
      const msg = await client.messages.create({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 400,
        system: BASE_SYSTEM,
        messages: [{ role: 'user', content: prompt }],
      });
      const text = msg.content.find(b => b.type === 'text')?.text || '';
      const clean = text.replace(/```json|```/g, '').trim();
      return JSON.parse(clean);
    } catch (e) {
      logger.error(`Rug check failed for ${symbol}: ${e.message}`);
      return { safe: false, riskLevel: 'HIGH', flags: ['check failed'], verdict: 'Could not verify safety' };
    }
  }

  // ── Step 2a: Extended thinking decision cycle (Claude Opus) ──────────────
  // Uses extended thinking for deeper analysis when ENABLE_REASONING=true.
  // Falls back to makeDecisions() on any failure.

  async makeDecisionsWithReasoning({ coins, openPositions, learningContext, strategyRules, capitalSol, maxPositionSol, sentimentContext = '', onchainContext = '' }) {
    const system = `${BASE_SYSTEM}

YOUR CURRENT STRATEGY RULES (you wrote these yourself based on experience):
${strategyRules.map((r, i) => `${i + 1}. ${r}`).join('\n')}`;

    const prompt = buildDecisionPrompt({ coins, openPositions, learningContext, capitalSol, maxPositionSol, sentimentContext, onchainContext });

    logger.info('🧠 Claude (extended thinking) making decisions...');
    try {
      const msg = await client.messages.create({
        model:      'claude-opus-4-1-20250805',
        max_tokens: 16000,
        thinking: {
          type:          'enabled',
          budget_tokens: 10000,
        },
        system,
        messages: [{ role: 'user', content: prompt }],
      });

      const thinking = msg.content.find(b => b.type === 'thinking')?.thinking || '';
      const text     = msg.content.find(b => b.type === 'text')?.text         || '';

      try {
        const clean = text.replace(/```json|```/g, '').trim();
        const json  = JSON.parse(clean);
        const actions = json.decisions?.map(d => `${d.action} ${d.symbol}`).join(', ') || 'none';
        logger.info(`🧠 [Extended] Decisions: ${actions}`);
        logger.info(`🧠 [Extended] Sentiment: ${json.marketSentiment} | ${json.summary}`);
        return { ...json, thinking };
      } catch (e) {
        logger.error(`Extended thinking parse failed: ${e.message}\nRaw: ${text.slice(0, 400)}`);
        return { decisions: [], summary: 'Parse error', marketSentiment: 'neutral', thinking };
      }
    } catch (e) {
      logger.error(`Extended thinking API call failed: ${e.message} — falling back to standard model`);
      const fallback = await this.makeDecisions({ coins, openPositions, learningContext, strategyRules, capitalSol, maxPositionSol });
      return { ...fallback, thinking: '' };
    }
  }

  // ── Step 2: Main decision cycle ───────────────────────────────────────────

  async makeDecisions({ coins, openPositions, learningContext, strategyRules, capitalSol, maxPositionSol }) {
    const system = `${BASE_SYSTEM}

YOUR CURRENT STRATEGY RULES (you wrote these yourself based on experience):
${strategyRules.map((r, i) => `${i + 1}. ${r}`).join('\n')}`;

    const prompt = buildDecisionPrompt({ coins, openPositions, learningContext, capitalSol, maxPositionSol });

    logger.info('🧠 Claude making decisions...');
    const msg = await client.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 2500,
      system,
      messages: [{ role: 'user', content: prompt }],
    });

    const text = msg.content.find(b => b.type === 'text')?.text || '';
    try {
      const clean = text.replace(/```json|```/g, '').trim();
      const json  = JSON.parse(clean);
      const actions = json.decisions?.map(d => `${d.action} ${d.symbol}`).join(', ') || 'none';
      logger.info(`🧠 Decisions: ${actions}`);
      logger.info(`🧠 Sentiment: ${json.marketSentiment} | ${json.summary}`);
      return json;
    } catch (e) {
      logger.error(`Decision parse failed: ${e.message}\nRaw: ${text.slice(0, 400)}`);
      return { decisions: [], summary: 'Parse error', marketSentiment: 'neutral' };
    }
  }

  // ── Step 3: Post-trade learning — rich, categorised insights ─────────────

  async generateLearnings({ symbol, entryReasoning, exitReason, pnlSol, pnlPct,
    holdTimeH, marketSnapshotAtEntry, marketSnapshotAtExit, strategyRules }) {

    const prompt = `You just ${pnlSol >= 0 ? 'WON' : 'LOST'} a trade on $${symbol}.

TRADE DETAILS:
- P&L: ${pnlSol >= 0 ? '+' : ''}${pnlSol.toFixed(4)} SOL (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(1)}%)
- Hold time: ${holdTimeH?.toFixed(1)}h
- Exit reason: ${exitReason}
- Entry reasoning: "${entryReasoning}"

MARKET AT ENTRY: ${JSON.stringify(marketSnapshotAtEntry || {})}
MARKET AT EXIT:  ${JSON.stringify(marketSnapshotAtExit  || {})}

CURRENT STRATEGY RULES:
${strategyRules?.join('\n') || 'none'}

Extract 2-3 specific, actionable learnings from this trade.
Each learning must reference concrete data (numbers, patterns, timing).
Categorize each as: entry_signal | exit_timing | risk_management | coin_specific | market_pattern

Output JSON array only:
[
  {
    "text": "specific insight under 150 chars",
    "category": "entry_signal | exit_timing | risk_management | coin_specific | market_pattern",
    "confidence": 60-95
  }
]`;

    try {
      const msg = await client.messages.create({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 600,
        system: BASE_SYSTEM,
        messages: [{ role: 'user', content: prompt }],
      });
      const text  = msg.content.find(b => b.type === 'text')?.text || '';
      const clean = text.replace(/```json|```/g, '').trim();
      const learnings = JSON.parse(clean);
      learnings.forEach(l => logger.info(`📚 [${l.category}] ${l.text}`));
      return learnings;
    } catch (e) {
      logger.error(`Learning generation failed: ${e.message}`);
      return [];
    }
  }

  // ── Step 4: Strategy evolution — Claude rewrites its own rules ────────────

  async evolveStrategy({ currentRules, recentTrades, stats, coinMemory }) {
    logger.info('🧬 Evolving strategy rules...');

    const tradeDigest = recentTrades.filter(t => t.exitTime).slice(-20).map(t =>
      `${t.pnlSol >= 0 ? 'W' : 'L'} ${t.symbol} ${t.pnlPct?.toFixed(1)}% | held ${t.holdTimeH?.toFixed(1)}h | exit: ${t.exitReason} | entry: "${t.reasoning?.slice(0, 80)}"`
    ).join('\n');

    const winRate = stats.totalTrades > 0 ? ((stats.wins / stats.totalTrades) * 100).toFixed(0) : 'N/A';

    const prompt = `You are reviewing your own trading performance to evolve your strategy.

CURRENT RULES (you wrote these):
${currentRules.map((r, i) => `${i + 1}. ${r}`).join('\n')}

PERFORMANCE: ${stats.totalTrades} trades | ${winRate}% win rate | ${stats.totalPnlSol?.toFixed(4)} SOL P&L
Consecutive losses: ${stats.consecutiveLosses || 0} | Avg win: +${stats.avgWinPct?.toFixed(1)}% | Avg loss: ${stats.avgLossPct?.toFixed(1)}%

RECENT 20 TRADES:
${tradeDigest || 'none yet'}

TOP COINS BY P&L:
${Object.entries(coinMemory).sort((a,b) => b[1].totalPnl - a[1].totalPnl).slice(0, 5)
  .map(([sym, m]) => `${sym}: ${m.wins}W/${m.losses}L, ${m.totalPnl?.toFixed(4)} SOL`).join('\n') || 'none'}

Based on real patterns in these results, rewrite your strategy rules.
Be specific — reference actual numbers. Drop rules that aren't working. Add rules based on what IS working.
Keep 4-7 rules total. Each rule should be actionable and specific.

Output JSON array of rule strings only — no preamble:
["rule 1", "rule 2", ...]`;

    try {
      const msg = await client.messages.create({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 800,
        system: BASE_SYSTEM,
        messages: [{ role: 'user', content: prompt }],
      });
      const text  = msg.content.find(b => b.type === 'text')?.text || '';
      const clean = text.replace(/```json|```/g, '').trim();
      const rules = JSON.parse(clean);
      logger.info(`🧬 New strategy (${rules.length} rules):`);
      rules.forEach((r, i) => logger.info(`   ${i + 1}. ${r}`));
      return rules;
    } catch (e) {
      logger.error(`Strategy evolution failed: ${e.message}`);
      return currentRules; // Keep existing rules on failure
    }
  }

  // ── Tweet generation ──────────────────────────────────────────────────────

  async generateBuyTweet({ symbol, amountSol, reasoning, confidence, txid, stats, handle, rugCheck }) {
    const prompt = `Write a tweet for autonomous trading bot ${handle} entering $${symbol}.

Trade: ${amountSol.toFixed(3)} SOL in | confidence: ${confidence}%
Reasoning: "${reasoning}"
Safety: ${rugCheck?.verdict || 'checked'}
Bot record: ${stats.totalTrades} trades | ${stats.totalTrades > 0 ? ((stats.wins/stats.totalTrades)*100).toFixed(0) : '—'}% win rate
TX: https://solscan.io/tx/${txid}

Rules: max 240 chars, sound like a sharp autonomous bot, include $${symbol}, mention it's AI-driven, honest tone. No hashtag spam.`;

    return this._generateTweet(prompt);
  }

  async generateSellTweet({ symbol, pnlSol, pnlPct, exitReason, txid, stats, handle, topLearning }) {
    const prompt = `Write a tweet for autonomous trading bot ${handle} closing $${symbol}.

Result: ${pnlSol >= 0 ? '+' : ''}${pnlSol?.toFixed(4)} SOL (${pnlPct >= 0 ? '+' : ''}${pnlPct?.toFixed(1)}%)
Exit: ${exitReason}
All-time P&L: ${stats.totalPnlSol?.toFixed(4)} SOL | ${stats.wins}W/${stats.losses}L
What I learned: "${topLearning || 'staying disciplined'}"
TX: https://solscan.io/tx/${txid}

Rules: max 240 chars. If a loss, own it — transparency builds trust. Include $${symbol}. Sound human but algorithmic.`;

    return this._generateTweet(prompt);
  }

  async generateStrategyEvolutionTweet({ oldRules, newRules, stats, handle }) {
    const prompt = `Write a tweet for autonomous bot ${handle} announcing it just rewrote its own trading rules.

Context: After ${stats.totalTrades} trades and ${((stats.wins/Math.max(1,stats.totalTrades))*100).toFixed(0)}% win rate, the bot evolved its strategy.
Notable change: one rule it dropped, one rule it added (pick from the diff below).

Old rules: ${oldRules.slice(0,3).join(' | ')}
New rules: ${newRules.slice(0,3).join(' | ')}

Max 240 chars. Make it sound impressive that a bot is self-improving. Reference real data.`;

    return this._generateTweet(prompt);
  }

  async _generateTweet(prompt) {
    try {
      const msg = await client.messages.create({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 300,
        system: BASE_SYSTEM,
        messages: [{ role: 'user', content: prompt }],
      });
      return msg.content.find(b => b.type === 'text')?.text?.trim() || '';
    } catch (e) {
      logger.error(`Tweet generation failed: ${e.message}`);
      return '';
    }
  }
}

// ─── Decision prompt ──────────────────────────────────────────────────────────

function buildDecisionPrompt({ coins, openPositions, learningContext, capitalSol, maxPositionSol, sentimentContext = '', onchainContext = '' }) {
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
Analyze everything above. Output trading decisions as JSON only — no preamble, no explanation outside the JSON.

Constraints:
- Max 2 new BUY decisions per cycle
- Only buy if liquidity > $200k AND holders > 300
- Every open position needs a SELL or HOLD decision
- Include your market snapshot for each BUY (used for post-trade learning)
- SKIP means "interesting but not now"

{
  "decisions": [
    {
      "action": "BUY" | "SELL" | "HOLD" | "SKIP",
      "symbol": "SYMBOL",
      "mint": "mint_address_only_for_BUY",
      "amountSol": <number, BUY only>,
      "reasoning": "<2-3 sentences referencing specific data>",
      "confidence": <1-100>,
      "exitReason": "<SELL only: stop_loss | take_profit | signal_change | time_exit>",
      "marketSnapshot": { "change1h": 0, "change24h": 0, "volume24h": 0, "liquidity": 0, "buyPressure": 0 }
    }
  ],
  "summary": "<1-2 sentence market read>",
  "marketSentiment": "bullish" | "bearish" | "neutral"
}`;
}

function shortNum(n) {
  if (!n) return '0';
  if (n >= 1e9) return (n/1e9).toFixed(1)+'B';
  if (n >= 1e6) return (n/1e6).toFixed(1)+'M';
  if (n >= 1e3) return (n/1e3).toFixed(0)+'K';
  return n.toFixed(0);
}
