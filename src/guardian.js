import axios from 'axios';
import { logger } from './logger.js';

// ── Circuit breaker thresholds ────────────────────────────────────────────────
// These are defaults — override in .env
const DEFAULTS = {
  MAX_DAILY_LOSS_SOL:      0.3,   // halt if down this much in 24h
  MAX_CONSECUTIVE_LOSSES:  4,     // halt after this many losses in a row
  MAX_OPEN_POSITIONS:      3,     // never hold more than this many at once
  MAX_TRADES_PER_HOUR:     4,     // rate limit — catches runaway loops
  MIN_WALLET_BALANCE_SOL:  0.1,   // halt and alert if balance drops below this
};

export class Guardian {
  constructor({ telegramBotToken, telegramChatId, config = {} }) {
    this.tgToken  = telegramBotToken;
    this.tgChatId = telegramChatId;
    this.limits   = { ...DEFAULTS, ...config };

    // Runtime state
    this._halted       = false;
    this._haltReason   = null;
    this._dailyLossSol = 0;
    this._dailyStart   = Date.now();
    this._tradeTimestamps = [];  // rolling window for rate limiting
    this._lastAlertTs  = {};     // dedupe alerts by type
  }

  // ── Called before EVERY trade attempt ────────────────────────────────────

  canTrade({ openPositionCount, consecutiveLosses, walletBalanceSol, isCopy = false }) {

    // Reset daily loss counter at midnight UTC
    if (Date.now() - this._dailyStart > 86_400_000) {
      this._dailyLossSol = 0;
      this._dailyStart   = Date.now();
      logger.info('🔄 Guardian: daily loss counter reset');
    }

    if (this._halted) {
      logger.warn(`🛑 HALTED: ${this._haltReason}`);
      return { allowed: false, reason: this._haltReason };
    }

    // Check wallet balance floor
    if (walletBalanceSol < this.limits.MIN_WALLET_BALANCE_SOL) {
      return this._halt(`Wallet balance ${walletBalanceSol.toFixed(4)} SOL below minimum ${this.limits.MIN_WALLET_BALANCE_SOL} SOL`);
    }

    // Check daily loss
    if (this._dailyLossSol <= -this.limits.MAX_DAILY_LOSS_SOL) {
      return this._halt(`Daily loss limit hit: ${this._dailyLossSol.toFixed(4)} SOL`);
    }

    // Check consecutive losses
    if (consecutiveLosses >= this.limits.MAX_CONSECUTIVE_LOSSES) {
      return this._halt(`${consecutiveLosses} consecutive losses — cooling down`);
    }

    // Check open positions cap
    if (openPositionCount >= this.limits.MAX_OPEN_POSITIONS) {
      logger.warn(`⚠️  At position limit (${openPositionCount}/${this.limits.MAX_OPEN_POSITIONS}) — no new buys`);
      return { allowed: false, reason: 'position_limit', soft: true };
    }

    // Rate limit: max N trades per hour
    const oneHourAgo = Date.now() - 3_600_000;
    this._tradeTimestamps = this._tradeTimestamps.filter(t => t > oneHourAgo);
    if (this._tradeTimestamps.length >= this.limits.MAX_TRADES_PER_HOUR) {
      logger.warn(`⚠️  Rate limit: ${this._tradeTimestamps.length} trades in last hour`);
      return { allowed: false, reason: 'rate_limit', soft: true };
    }

    return { allowed: true };
  }

  // ── Record outcomes so guardian stays informed ────────────────────────────

  recordTrade() {
    this._tradeTimestamps.push(Date.now());
  }

  recordPnl(pnlSol) {
    if (pnlSol < 0) {
      this._dailyLossSol += pnlSol;
      logger.info(`📉 Guardian daily loss tracker: ${this._dailyLossSol.toFixed(4)} SOL`);
    }
  }

  // ── Manual controls ────────────────────────────────────────────────────────

  pause(reason = 'manual') {
    this._halted     = true;
    this._haltReason = reason;
    logger.warn(`⛔ Bot PAUSED: ${reason}`);
    this.alert(`⛔ Bot manually paused: ${reason}`, 'pause');
  }

  resume() {
    this._halted     = false;
    this._haltReason = null;
    logger.info('▶️  Bot RESUMED');
    this.alert('▶️ Bot resumed and trading again', 'resume');
  }

  isHalted()    { return this._halted; }
  getStatus()   {
    return {
      halted:            this._halted,
      haltReason:        this._haltReason,
      dailyLossSol:      this._dailyLossSol,
      tradesLastHour:    this._tradeTimestamps.filter(t => t > Date.now() - 3_600_000).length,
      limits:            this.limits,
    };
  }

  // ── Telegram alerts ───────────────────────────────────────────────────────

  async alert(message, type = 'info', force = false) {
    logger.info(`📱 Alert [${type}]: ${message}`);

    if (!this.tgToken || !this.tgChatId) return;

    // Dedupe — don't spam same alert type more than once per 10 min
    const now = Date.now();
    if (!force && this._lastAlertTs[type] && now - this._lastAlertTs[type] < 600_000) return;
    this._lastAlertTs[type] = now;

    const emoji = {
      halt:     '🛑', trade:    '💰', loss:     '❌',
      win:      '✅', pause:    '⛔', resume:   '▶️',
      warning:  '⚠️', info:     'ℹ️', balance:  '💳',
    }[type] || 'ℹ️';

    const text = `${emoji} *DEGEN.AI*\n${message}\n\n_${new Date().toUTCString()}_`;

    try {
      await axios.post(`https://api.telegram.org/bot${this.tgToken}/sendMessage`, {
        chat_id:    this.tgChatId,
        text,
        parse_mode: 'Markdown',
      }, { timeout: 8000 });
    } catch (e) {
      logger.warn(`Telegram alert failed: ${e.message}`);
    }
  }

  // Shorthand alerts called from index.js
  async alertTrade({ action, symbol, amountSol, pnlSol, pnlPct, txid }) {
    if (action === 'BUY') {
      await this.alert(
        `BUY $${symbol}\n${amountSol.toFixed(4)} SOL\nhttps://solscan.io/tx/${txid}`,
        'trade'
      );
    } else {
      const won = pnlSol >= 0;
      await this.alert(
        `SELL $${symbol}\n${won ? '+' : ''}${pnlSol.toFixed(4)} SOL (${pnlPct.toFixed(1)}%)\nhttps://solscan.io/tx/${txid}`,
        won ? 'win' : 'loss'
      );
      this.recordPnl(pnlSol);
    }
  }

  async alertLowBalance(balanceSol) {
    await this.alert(
      `Wallet balance low: ${balanceSol.toFixed(4)} SOL\nCheck the bot — may be running out of gas money`,
      'balance', true  // force — always send this one
    );
  }

  async alertWhaleSignal({ symbol, action, solAmount }) {
    await this.alert(
      `🐋 Whale ${action} $${symbol} (${solAmount.toFixed(3)} SOL)\nCopying...`,
      'info'
    );
  }

  // ── Internal halt ─────────────────────────────────────────────────────────

  _halt(reason) {
    this._halted     = true;
    this._haltReason = reason;
    logger.error(`🛑 CIRCUIT BREAKER: ${reason}`);
    this.alert(`🛑 CIRCUIT BREAKER TRIGGERED\n${reason}\n\nBot has halted. Check logs and resume manually.`, 'halt', true);
    return { allowed: false, reason };
  }
}
