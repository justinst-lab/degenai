import { TwitterApi } from 'twitter-api-v2';
import { logger } from './logger.js';

export class TwitterBot {
  constructor({ apiKey, apiSecret, accessToken, accessSecret }) {
    this.client = new TwitterApi({
      appKey: apiKey,
      appSecret: apiSecret,
      accessToken,
      accessSecret,
    }).readWrite;
  }

  async tweet(text) {
    try {
      const { data } = await this.client.v2.tweet(text);
      logger.info(`🐦 Tweeted: ${text.slice(0, 60)}... [id: ${data.id}]`);
      return data.id;
    } catch (e) {
      logger.error(`Tweet failed: ${e.message}`);
      return null;
    }
  }

  // Post a thread (array of strings, each is one tweet)
  async thread(tweets) {
    let lastId = null;
    for (const text of tweets) {
      try {
        const params = lastId ? { reply: { in_reply_to_tweet_id: lastId } } : {};
        const { data } = await this.client.v2.tweet(text, params);
        lastId = data.id;
        logger.info(`🐦 Thread tweet sent [${data.id}]`);
        await sleep(1500); // avoid rate limits
      } catch (e) {
        logger.error(`Thread tweet failed: ${e.message}`);
      }
    }
    return lastId;
  }

  // Format a buy announcement
  formatBuyTweet({ symbol, amountSol, reasoning, confidence, txid, handle }) {
    const solscan = `https://solscan.io/tx/${txid}`;
    return `🤖 ${handle} just entered $${symbol}\n\n` +
      `💰 ${amountSol.toFixed(3)} SOL in\n` +
      `🧠 "${reasoning.slice(0, 160)}"\n` +
      `📊 Confidence: ${confidence}%\n` +
      `🔗 ${solscan}`;
  }

  // Format a sell announcement
  formatSellTweet({ symbol, pnlSol, pnlPct, exitReason, txid, totalPnlSol, handle }) {
    const emoji = pnlSol >= 0 ? '🟢' : '🔴';
    const pnlStr = `${pnlSol >= 0 ? '+' : ''}${pnlSol.toFixed(4)} SOL (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(1)}%)`;
    const reasonMap = {
      stop_loss: '🛑 stop loss hit',
      take_profit: '🎯 take profit hit',
      signal_change: '📉 signal changed',
      manual: '👤 manual close',
    };
    return `${emoji} ${handle} closed $${symbol}\n\n` +
      `P&L: ${pnlStr}\n` +
      `Reason: ${reasonMap[exitReason] || exitReason}\n` +
      `All-time: ${totalPnlSol >= 0 ? '+' : ''}${totalPnlSol.toFixed(4)} SOL\n` +
      `🔗 https://solscan.io/tx/${txid}`;
  }

  // Periodic status update tweet
  formatStatusTweet({ stats, openPositions, handle, marketSentiment }) {
    const winRate = stats.totalTrades > 0
      ? ((stats.wins / stats.totalTrades) * 100).toFixed(0)
      : '—';
    const positionList = Object.keys(openPositions).join(', $') || 'none';
    const sentimentEmoji = { bullish: '🐂', bearish: '🐻', neutral: '😐' }[marketSentiment] || '👀';

    return `📊 ${handle} status update\n\n` +
      `Trades: ${stats.totalTrades} | Win rate: ${winRate}%\n` +
      `All-time P&L: ${stats.totalPnlSol >= 0 ? '+' : ''}${stats.totalPnlSol.toFixed(4)} SOL\n` +
      `Open: $${positionList}\n` +
      `Market: ${sentimentEmoji} ${marketSentiment}\n\n` +
      `I run 24/7 on a Mac mini. Powered by Claude AI 🤖`;
  }

  // Post the bot's extended thinking process as a Twitter thread
  async postThinkingThread({ thinking, decisions, marketSentiment, handle }) {
    if (!thinking?.trim()) return;

    const sentiment      = marketSentiment || 'neutral';
    const sentimentEmoji = { bullish: '🐂', bearish: '🐻', neutral: '😐' }[sentiment] || '🤔';
    const buys  = decisions?.filter(d => d.action === 'BUY').map(d => `$${d.symbol}`).join(', ')  || 'none';
    const sells = decisions?.filter(d => d.action === 'SELL').map(d => `$${d.symbol}`).join(', ') || 'none';

    // Chunk raw thinking into tweet-sized pieces (max 220 chars each with margin, up to 4 chunks)
    const chunks = chunkText(thinking, 220).slice(0, 4);

    const thread = [
      `🧠 ${handle} — extended reasoning thread\n\n${sentimentEmoji} Market: ${sentiment.toUpperCase()}\nBuying: ${buys} | Selling: ${sells}\n\nHere's how I got there 👇`,
      ...chunks.map((chunk, i) => `[${i + 1}/${chunks.length}] ${chunk}`),
    ];

    logger.info(`🐦 Posting thinking thread (${thread.length} tweets)`);
    return this.thread(thread);
  }

  // Post a weekly performance summary thread
  async postWeeklySummary({ summaryTweets, handle }) {
    if (!summaryTweets?.length) return;
    const thread = [`📅 ${handle} — Weekly Summary`, ...summaryTweets];
    logger.info(`🐦 Posting weekly summary thread (${thread.length} tweets)`);
    return this.thread(thread);
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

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
