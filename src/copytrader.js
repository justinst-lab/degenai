import { logger } from './logger.js';

// How stale a whale signal can be before we ignore it (ms)
const MAX_SIGNAL_AGE_MS = 4 * 60 * 1000; // 4 minutes

export class CopyTrader {
  constructor({ wallet, memory, ai, twitter, config }) {
    this.wallet   = wallet;
    this.memory   = memory;
    this.ai       = ai;
    this.twitter  = twitter;
    this.config   = config;

    // Pending signals queue (from webhook, waiting to execute)
    this._queue = [];
  }

  // ── Called by webhook handler or poll loop when whale moves ──────────────

  async onWhaleMove(move) {
    logger.info(`🐋 Signal received: ${move.action} ${move.tokenSymbol} | age: ${(move.ageMs/1000).toFixed(0)}s`);

    // Ignore stale signals (e.g. if bot was down)
    if (move.ageMs > MAX_SIGNAL_AGE_MS) {
      logger.warn(`⏰ Signal too old (${(move.ageMs/1000).toFixed(0)}s) — skipping`);
      return;
    }

    if (move.action === 'BUY') {
      await this._handleWhaleBuy(move);
    } else if (move.action === 'SELL') {
      await this._handleWhaleSell(move);
    }
  }

  // ── Whale bought something → we auto-buy ─────────────────────────────────

  async _handleWhaleBuy(move) {
    const { tokenSymbol, tokenMint, solAmount, signature } = move;

    // Don't double-buy
    const open = this.memory.getOpenPositions();
    if (open[tokenSymbol]) {
      logger.info(`↩️  Already holding ${tokenSymbol} — skipping copy`);
      return;
    }

    // Rug check even on whale copies — whales sometimes get rugged too
    logger.info(`🔍 Rug checking ${tokenSymbol} before copy...`);
    const rug = await this.ai.rugCheck({
      symbol:    tokenSymbol,
      mint:      tokenMint,
      liquidity: null,  // will rely on other signals
      holders:   null,
      change24h: null,
      volume24h: null,
      mcap:      null,
    });

    if (rug.riskLevel === 'RUG') {
      logger.warn(`🚫 Rug check FAILED on whale copy ${tokenSymbol}: ${rug.verdict}`);
      await this._tweetSkipped({ tokenSymbol, reason: `rug risk: ${rug.verdict}` });
      return;
    }

    const copyAmountSol = this.config.copyTradeSizeSol;
    logger.info(`🟢 COPY BUY ${tokenSymbol} | ${copyAmountSol} SOL | whale put in ${solAmount.toFixed(3)} SOL`);

    let txid = `DRY_COPY_${Date.now()}`;
    let tokensReceived = copyAmountSol * 1000; // placeholder for dry run

    if (!this.config.dryRun && this.wallet) {
      const result = await this.wallet.buyToken({
        mint: tokenMint,
        amountSol: copyAmountSol,
        liquidityUsd: 500_000, // assume decent liquidity since whale is buying
      });

      if (!result) {
        logger.error(`Copy buy execution failed for ${tokenSymbol}`);
        return;
      }
      txid           = result.txid;
      tokensReceived = result.tokensReceived;
    }

    // Record as a copy trade (flagged separately in memory)
    this.memory.recordBuy({
      symbol:   tokenSymbol,
      mint:     tokenMint,
      entryPrice: copyAmountSol / (tokensReceived || 1),
      amountSol:  copyAmountSol,
      tokens:     tokensReceived,
      txid,
      reasoning:  `Copying whale wallet ${this.config.targetWallet.slice(0, 8)}... who bought ${solAmount.toFixed(3)} SOL worth`,
      signal:     'COPY',
      confidence: 80,
      marketSnapshot: { whaleSolAmount: solAmount, whaleTxid: signature },
      isCopyTrade: true,
      whaleSignal: move,
    });

    // Record in copy trade stats
    this.memory.recordCopySignal({
      action: 'BUY',
      tokenSymbol, tokenMint,
      whaleSolAmount: solAmount,
      copySolAmount:  copyAmountSol,
      txid, timestamp: Date.now(),
    });

    // Tweet it
    const tweet = await this._buildBuyTweet({ move, copyAmountSol, txid, rug });
    await this._postTweet(tweet);
  }

  // ── Whale sold something → if we hold it, we sell too ────────────────────

  async _handleWhaleSell(move) {
    const { tokenSymbol, tokenMint, solAmount, signature } = move;
    const open = this.memory.getOpenPositions();

    if (!open[tokenSymbol]) {
      logger.info(`↩️  No position in ${tokenSymbol} to copy-sell`);
      return;
    }

    const pos = open[tokenSymbol];
    logger.info(`🔴 COPY SELL ${tokenSymbol} | whale sold ${solAmount.toFixed(3)} SOL worth`);

    let txid       = `DRY_COPY_SELL_${Date.now()}`;
    let solReceived = pos.amountSol; // placeholder

    if (!this.config.dryRun && this.wallet) {
      const tokenBal = await this.wallet.getTokenBalance(tokenMint);
      if (tokenBal <= 0) {
        logger.warn(`No ${tokenSymbol} tokens in wallet`);
        return;
      }
      const result = await this.wallet.sellToken({ mint: tokenMint, tokenAmount: tokenBal });
      if (!result) { logger.error(`Copy sell failed for ${tokenSymbol}`); return; }
      txid        = result.txid;
      solReceived = result.solReceived;
    }

    const pnlSol = solReceived - pos.amountSol;
    const pnlPct = (pnlSol / pos.amountSol) * 100;

    // Generate learnings
    const newLearnings = await this.ai.generateLearnings({
      symbol: tokenSymbol,
      entryReasoning: pos.reasoning,
      exitReason: 'whale_sold',
      pnlSol, pnlPct,
      holdTimeH: (Date.now() - pos.entryTime) / 3600000,
      marketSnapshotAtEntry: pos.marketSnapshot,
      marketSnapshotAtExit:  { whaleSoldAmount: solAmount },
      strategyRules: this.memory.getStrategyRules(),
    });

    this.memory.recordSell({
      symbol: tokenSymbol,
      exitPrice: solReceived / (pos.tokens || 1),
      exitReason: 'whale_sold',
      txid, pnlSol, pnlPct,
      newLearnings,
    });

    // Update copy trade stats
    this.memory.recordCopySignal({
      action: 'SELL',
      tokenSymbol, pnlSol, pnlPct,
      whaleSolAmount: solAmount,
      txid, timestamp: Date.now(),
    });

    const tweet = this._buildSellTweet({ move, pnlSol, pnlPct, txid });
    await this._postTweet(tweet);
  }

  // ── Tweet builders ────────────────────────────────────────────────────────

  async _buildBuyTweet({ move, copyAmountSol, txid, rug }) {
    const riskTag = rug.riskLevel === 'HIGH' ? ' ⚠️ high risk' : '';
    return `👁️ ${this.config.handle} copying whale move\n\n` +
      `$${move.tokenSymbol} — whale put in ${move.solAmount.toFixed(2)} SOL\n` +
      `My position: ${copyAmountSol} SOL${riskTag}\n` +
      `Whale: ${this.config.targetWallet.slice(0, 8)}...\n` +
      `🔗 https://solscan.io/tx/${txid}`;
  }

  _buildSellTweet({ move, pnlSol, pnlPct, txid }) {
    const emoji = pnlSol >= 0 ? '✅' : '❌';
    return `${emoji} ${this.config.handle} exiting with whale\n\n` +
      `$${move.tokenSymbol} closed\n` +
      `P&L: ${pnlSol >= 0 ? '+' : ''}${pnlSol.toFixed(4)} SOL (${pnlPct.toFixed(1)}%)\n` +
      `Whale sold → we sold\n` +
      `🔗 https://solscan.io/tx/${txid}`;
  }

  async _tweetSkipped({ tokenSymbol, reason }) {
    const tweet = `🚫 ${this.config.handle} skipped whale copy\n\n$${tokenSymbol} flagged: ${reason}\nDiscipline > FOMO`;
    await this._postTweet(tweet);
  }

  async _postTweet(text) {
    if (!text) return;
    if (this.config.dryRun) {
      logger.info(`[DRY COPY TWEET]\n${text}\n`);
    } else {
      await this.twitter.tweet(text);
    }
  }
}
