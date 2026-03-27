import { logger } from './logger.js';
import { getWallet } from './wallets.js';

// How long a signal stays "active" for consensus matching
const CONSENSUS_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

// Thresholds to trigger different alert levels
const THRESHOLDS = {
  SOFT:   { wallets: 3, weightedScore: 1.5 }, // interesting, tell Claude
  STRONG: { wallets: 5, weightedScore: 3.0 }, // strong signal, auto-flag
  NUKE:   { wallets: 8, weightedScore: 5.0 }, // nuke signal — everyone's in
};

export class ConsensusDetector {
  constructor() {
    // tokenMint → [{ address, name, tier, weight, solAmount, timestamp }]
    this._signals = new Map();
    this._firedConsensus = new Set(); // prevent re-firing same signal
  }

  // ── Record a new wallet signal ────────────────────────────────────────────

  recordSignal({ address, tokenMint, tokenSymbol, action, solAmount, timestamp = Date.now() }) {
    if (action !== 'BUY') return null; // only track buy consensus

    const walletMeta = getWallet(address);
    if (!walletMeta) return null;

    const key = tokenMint;
    if (!this._signals.has(key)) this._signals.set(key, []);

    // Prune stale signals
    const now = Date.now();
    const fresh = this._signals.get(key).filter(s => now - s.timestamp < CONSENSUS_WINDOW_MS);

    // Don't double-count same wallet
    const alreadyCounted = fresh.find(s => s.address === address);
    if (alreadyCounted) return null;

    fresh.push({
      address, tokenSymbol,
      name:      walletMeta.name,
      tier:      walletMeta.tier,
      weight:    walletMeta.baseWeight,
      solAmount, timestamp,
    });
    this._signals.set(key, fresh);

    return this._checkConsensus(tokenMint, tokenSymbol, fresh);
  }

  // ── Check if any threshold is crossed ────────────────────────────────────

  _checkConsensus(tokenMint, tokenSymbol, signals) {
    const uniqueWallets   = signals.length;
    const weightedScore   = signals.reduce((s, x) => s + x.weight, 0);
    const cabalCount      = signals.filter(s => s.tier === 1).length;
    const tier2Count      = signals.filter(s => s.tier === 2).length;
    const avgSol          = signals.reduce((s, x) => s + (x.solAmount || 0), 0) / signals.length;

    let level = null;
    if (uniqueWallets >= THRESHOLDS.NUKE.wallets   && weightedScore >= THRESHOLDS.NUKE.weightedScore)   level = 'NUKE';
    else if (uniqueWallets >= THRESHOLDS.STRONG.wallets && weightedScore >= THRESHOLDS.STRONG.weightedScore) level = 'STRONG';
    else if (uniqueWallets >= THRESHOLDS.SOFT.wallets   && weightedScore >= THRESHOLDS.SOFT.weightedScore)   level = 'SOFT';

    if (!level) return null;

    // Don't re-fire same consensus at same or lower level
    const fireKey = `${tokenMint}:${level}`;
    if (this._firedConsensus.has(fireKey)) return null;
    this._firedConsensus.add(fireKey);

    const consensus = {
      level,
      tokenMint, tokenSymbol,
      uniqueWallets, weightedScore: weightedScore.toFixed(2),
      cabalCount, tier2Count,
      avgSolAmount: avgSol,
      wallets: signals.map(s => `${s.name}(t${s.tier})`),
      timestamp: Date.now(),
    };

    const emoji = { SOFT: '👀', STRONG: '🔥', NUKE: '☢️' }[level];
    logger.info(`${emoji} CONSENSUS ${level}: $${tokenSymbol} | ${uniqueWallets} wallets | score ${weightedScore.toFixed(1)} | cabal: ${cabalCount}`);
    logger.info(`   Wallets: ${consensus.wallets.join(', ')}`);

    return consensus;
  }

  // ── Get current active signals for a token ────────────────────────────────

  getSignals(tokenMint) {
    const now = Date.now();
    const signals = this._signals.get(tokenMint) || [];
    return signals.filter(s => now - s.timestamp < CONSENSUS_WINDOW_MS);
  }

  // ── Build summary for Claude's context ────────────────────────────────────

  buildContext() {
    const now    = Date.now();
    const active = [];

    for (const [mint, signals] of this._signals.entries()) {
      const fresh = signals.filter(s => now - s.timestamp < CONSENSUS_WINDOW_MS);
      if (fresh.length < 2) continue;

      const score  = fresh.reduce((s, x) => s + x.weight, 0);
      const symbol = fresh[0].tokenSymbol;
      active.push({ symbol, mint, count: fresh.length, score: score.toFixed(1),
        wallets: fresh.map(s => s.name).join(', '),
        cabal: fresh.filter(s => s.tier === 1).length });
    }

    if (!active.length) return '';

    active.sort((a, b) => b.score - a.score);

    let ctx = `\n── LIVE WALLET CONSENSUS (last 10 min) ──\n`;
    active.forEach(a => {
      const emoji = a.count >= 8 ? '☢️' : a.count >= 5 ? '🔥' : '👀';
      ctx += `${emoji} $${a.symbol}: ${a.count} wallets (score ${a.score})${a.cabal ? ` | ${a.cabal} cabal` : ''}\n`;
      ctx += `   ${a.wallets}\n`;
    });
    return ctx;
  }

  // Clean up old signals to prevent memory leak
  prune() {
    const now = Date.now();
    for (const [mint, signals] of this._signals.entries()) {
      const fresh = signals.filter(s => now - s.timestamp < CONSENSUS_WINDOW_MS);
      if (fresh.length === 0) this._signals.delete(mint);
      else this._signals.set(mint, fresh);
    }
    // Also prune fired set periodically — old consensus can re-fire after 30 min
    // (not implemented here for simplicity — just clear after enough time)
  }
}
