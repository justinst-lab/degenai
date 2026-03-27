import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(__dirname, '../data/state.json');

// ─── Default state shape ──────────────────────────────────────────────────────
const DEFAULT_STATE = {
  // Every completed trade, rich with context
  trades: [],

  // Currently open positions
  openPositions: {},

  // Rolling performance stats
  stats: {
    totalTrades: 0,
    wins: 0,
    losses: 0,
    totalPnlSol: 0,
    biggestWin: null,
    biggestLoss: null,
    avgHoldTimeHours: 0,
    avgWinPct: 0,
    avgLossPct: 0,
    consecutiveLosses: 0,
    consecutiveWins: 0,
  },

  // Per-coin performance memory
  coinMemory: {},  // symbol → { wins, losses, totalPnl, avgEntry, lastTrade }

  // Time-of-day performance (hour 0–23)
  hourlyPerformance: {},

  // Structured learnings (beyond simple strings)
  learnings: [],       // { text, tradeId, confidence, category, createdAt }

  // Claude's self-written strategy rules — evolves over time
  strategyRules: [
    'Only buy coins with liquidity > $200k to avoid rug pulls',
    'Max 10% of portfolio per position',
    'Cut losses at -20%, take profits at +50%',
    'Prefer coins showing buy pressure > 60% and positive 1h momentum',
    'Avoid coins with fewer than 500 holders — low holder count = high rug risk',
  ],

  // Meta
  lastScanTime: null,
  lastStrategyEvolution: null,
  createdAt: new Date().toISOString(),
};

// ─── Memory class ─────────────────────────────────────────────────────────────
export class Memory {
  constructor() {
    this.state = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(DATA_FILE)) {
        const raw = fs.readFileSync(DATA_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        // Deep merge to pick up any new fields added to DEFAULT_STATE
        return deepMerge(DEFAULT_STATE, parsed);
      }
    } catch (e) {
      logger.error(`Failed to load state: ${e.message}`);
    }
    logger.info('📂 Starting with fresh state');
    return JSON.parse(JSON.stringify(DEFAULT_STATE));
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      fs.writeFileSync(DATA_FILE, JSON.stringify(this.state, null, 2));
    } catch (e) {
      logger.error(`Failed to save state: ${e.message}`);
    }
  }

  // ─── Rich learning context for Claude ──────────────────────────────────────

  getLearningContext() {
    const { stats, learnings, strategyRules, coinMemory, hourlyPerformance, openPositions, trades } = this.state;

    const winRate   = stats.totalTrades > 0 ? ((stats.wins / stats.totalTrades) * 100).toFixed(1) : 'N/A';
    const currentHr = new Date().getHours();
    const hrPerf    = hourlyPerformance[currentHr];

    let ctx = `╔══════════════════════════════════════╗\n`;
    ctx += `║         AGENT MEMORY SYSTEM          ║\n`;
    ctx += `╚══════════════════════════════════════╝\n\n`;

    // ── Overall performance ──
    ctx += `── PERFORMANCE ──\n`;
    ctx += `Trades: ${stats.totalTrades} | Win rate: ${winRate}% | All-time P&L: ${stats.totalPnlSol >= 0 ? '+' : ''}${stats.totalPnlSol.toFixed(4)} SOL\n`;
    if (stats.avgWinPct)  ctx += `Avg win: +${stats.avgWinPct.toFixed(1)}% | Avg loss: ${stats.avgLossPct.toFixed(1)}%\n`;
    if (stats.avgHoldTimeHours) ctx += `Avg hold time: ${stats.avgHoldTimeHours.toFixed(1)}h\n`;
    if (stats.consecutiveLosses >= 2) ctx += `⚠️  ${stats.consecutiveLosses} consecutive losses — be cautious\n`;
    if (stats.consecutiveWins >= 3)   ctx += `✅ ${stats.consecutiveWins} consecutive wins — momentum building\n`;
    if (stats.biggestWin)  ctx += `Best: ${stats.biggestWin.symbol} +${stats.biggestWin.pnlPct?.toFixed(1)}%\n`;
    if (stats.biggestLoss) ctx += `Worst: ${stats.biggestLoss.symbol} ${stats.biggestLoss.pnlPct?.toFixed(1)}%\n`;

    // ── Coin-specific memory ──
    const coinEntries = Object.entries(coinMemory).sort((a, b) => b[1].totalPnl - a[1].totalPnl);
    if (coinEntries.length > 0) {
      ctx += `\n── COIN MEMORY ──\n`;
      coinEntries.slice(0, 8).forEach(([sym, m]) => {
        const wr = m.wins + m.losses > 0 ? ((m.wins / (m.wins + m.losses)) * 100).toFixed(0) : '?';
        const daysSince = m.lastTrade ? ((Date.now() - m.lastTrade) / 86400000).toFixed(0) : '?';
        ctx += `${sym}: ${m.wins}W/${m.losses}L (${wr}%) | P&L: ${m.totalPnl >= 0 ? '+' : ''}${m.totalPnl.toFixed(4)} SOL | last: ${daysSince}d ago\n`;
      });
    }

    // ── Time-of-day insight ──
    if (hrPerf && hrPerf.trades >= 3) {
      const hrWr = ((hrPerf.wins / hrPerf.trades) * 100).toFixed(0);
      ctx += `\n── TIME CONTEXT ──\n`;
      ctx += `This hour (${currentHr}:00 UTC) historically: ${hrWr}% win rate over ${hrPerf.trades} trades\n`;
    }

    // ── Learnings ──
    if (learnings.length > 0) {
      ctx += `\n── LEARNED INSIGHTS ──\n`;
      // Group by category
      const byCategory = {};
      learnings.slice(-20).forEach(l => {
        const cat = l.category || 'general';
        if (!byCategory[cat]) byCategory[cat] = [];
        byCategory[cat].push(l);
      });
      Object.entries(byCategory).forEach(([cat, items]) => {
        ctx += `[${cat}]\n`;
        items.slice(-3).forEach(l => ctx += `  • ${l.text}\n`);
      });
    }

    // ── Strategy rules (self-evolved) ──
    if (strategyRules.length > 0) {
      ctx += `\n── CURRENT STRATEGY RULES (self-written) ──\n`;
      strategyRules.forEach((r, i) => ctx += `${i + 1}. ${r}\n`);
    }

    // ── Recent trade log ──
    const recent = trades.filter(t => t.exitTime).slice(-8);
    if (recent.length > 0) {
      ctx += `\n── RECENT CLOSED TRADES ──\n`;
      recent.forEach(t => {
        const held = t.exitTime && t.timestamp ? ((t.exitTime - t.timestamp) / 3600000).toFixed(1) : '?';
        ctx += `${t.pnlSol >= 0 ? '✅' : '❌'} ${t.symbol} | ${t.pnlSol >= 0 ? '+' : ''}${t.pnlSol?.toFixed(4)} SOL (${t.pnlPct?.toFixed(1)}%) | held ${held}h | ${t.exitReason}\n`;
        if (t.reasoning) ctx += `   entry: "${t.reasoning.slice(0, 100)}"\n`;
      });
    }

    // ── Open positions ──
    const openKeys = Object.keys(openPositions);
    if (openKeys.length > 0) {
      ctx += `\n── OPEN POSITIONS ──\n`;
      openKeys.forEach(sym => {
        const p = openPositions[sym];
        const heldH = ((Date.now() - p.entryTime) / 3600000).toFixed(1);
        ctx += `${sym}: ${p.amountSol} SOL | entry ${p.entryPrice?.toFixed(8)} | held ${heldH}h\n`;
      });
    }

    return ctx;
  }

  // ─── Record trade events ────────────────────────────────────────────────────

  recordBuy({ symbol, mint, entryPrice, amountSol, tokens, txid, reasoning, signal, confidence, marketSnapshot }) {
    const tradeId = `${symbol}-${Date.now()}`;
    const hour    = new Date().getHours();

    const record = {
      tradeId, action: 'BUY', symbol, mint,
      entryPrice, amountSol, tokens, txid,
      reasoning, signal, confidence,
      marketSnapshot, // save market conditions at entry for post-mortem
      entryHour: hour,
      timestamp: Date.now(),
    };

    this.state.openPositions[symbol] = { ...record, entryTime: Date.now() };
    this.state.trades.push(record);
    this.save();
    logger.info(`📝 BUY recorded: ${symbol} @ ${entryPrice} SOL | id: ${tradeId}`);
    return tradeId;
  }

  recordSell({ symbol, exitPrice, exitReason, txid, pnlSol, pnlPct, newLearnings }) {
    const pos = this.state.openPositions[symbol];
    if (!pos) { logger.warn(`No open position for ${symbol}`); return; }

    const exitTime    = Date.now();
    const holdTimeH   = (exitTime - pos.entryTime) / 3600000;
    const isWin       = pnlSol >= 0;

    // Update the trade record
    const tradeIdx = [...this.state.trades].reverse()
      .findIndex(t => t.symbol === symbol && t.action === 'BUY' && !t.exitPrice);
    if (tradeIdx !== -1) {
      const realIdx = this.state.trades.length - 1 - tradeIdx;
      Object.assign(this.state.trades[realIdx], { exitPrice, exitReason, txid, pnlSol, pnlPct, exitTime, holdTimeH });
    }

    // Update global stats
    const s = this.state.stats;
    s.totalTrades++;
    s.totalPnlSol += pnlSol;
    if (isWin) {
      s.wins++;
      s.consecutiveWins  = (s.consecutiveWins || 0) + 1;
      s.consecutiveLosses = 0;
      s.avgWinPct = ((s.avgWinPct * (s.wins - 1)) + pnlPct) / s.wins;
      if (!s.biggestWin || pnlSol > s.biggestWin.pnlSol) s.biggestWin = { symbol, pnlSol, pnlPct };
    } else {
      s.losses++;
      s.consecutiveLosses = (s.consecutiveLosses || 0) + 1;
      s.consecutiveWins   = 0;
      s.avgLossPct = ((s.avgLossPct * (s.losses - 1)) + pnlPct) / s.losses;
      if (!s.biggestLoss || pnlSol < s.biggestLoss.pnlSol) s.biggestLoss = { symbol, pnlSol, pnlPct };
    }
    s.avgHoldTimeHours = ((s.avgHoldTimeHours * (s.totalTrades - 1)) + holdTimeH) / s.totalTrades;

    // Update per-coin memory
    if (!this.state.coinMemory[symbol]) this.state.coinMemory[symbol] = { wins: 0, losses: 0, totalPnl: 0, trades: 0 };
    const cm = this.state.coinMemory[symbol];
    cm.trades++;
    cm.totalPnl  += pnlSol;
    cm.lastTrade  = exitTime;
    cm.lastPnlPct = pnlPct;
    if (isWin) cm.wins++; else cm.losses++;

    // Update hourly performance
    const hr = pos.entryHour ?? new Date().getHours();
    if (!this.state.hourlyPerformance[hr]) this.state.hourlyPerformance[hr] = { trades: 0, wins: 0, totalPnl: 0 };
    const hp = this.state.hourlyPerformance[hr];
    hp.trades++;
    hp.totalPnl += pnlSol;
    if (isWin) hp.wins++;

    // Store learnings
    if (newLearnings?.length) {
      newLearnings.forEach(l => {
        this.state.learnings.push({
          text: l.text,
          category: l.category,
          confidence: l.confidence,
          tradeId: pos.tradeId,
          symbol,
          pnlPct,
          createdAt: new Date().toISOString(),
        });
      });
      // Cap at 100 learnings, keep highest confidence
      if (this.state.learnings.length > 100) {
        this.state.learnings = this.state.learnings
          .sort((a, b) => (b.confidence || 50) - (a.confidence || 50))
          .slice(0, 100);
      }
    }

    delete this.state.openPositions[symbol];
    this.save();
    logger.info(`📝 SELL recorded: ${symbol} ${pnlSol >= 0 ? '+' : ''}${pnlSol.toFixed(4)} SOL`);
  }

  // Store Claude's evolved strategy rules
  updateStrategyRules(rules) {
    this.state.strategyRules = rules;
    this.state.lastStrategyEvolution = new Date().toISOString();
    this.save();
    logger.info(`🧬 Strategy rules updated (${rules.length} rules)`);
  }

  shouldEvolveStrategy() {
    // Evolve strategy every 10 completed trades or after 3 consecutive losses
    const { totalTrades, consecutiveLosses } = this.state.stats;
    const lastEvolved = this.state.lastStrategyEvolution;
    const tradesSinceEvolution = lastEvolved
      ? totalTrades - (this._tradesAtLastEvolution || 0)
      : totalTrades;

    if (consecutiveLosses >= 3) return true;
    if (tradesSinceEvolution >= 10) return true;
    return false;
  }

  markStrategyEvolved() {
    this._tradesAtLastEvolution = this.state.stats.totalTrades;
    this.state.lastStrategyEvolution = new Date().toISOString();
    this.save();
  }

  updateLastScan() {
    this.state.lastScanTime = new Date().toISOString();
    this.save();
  }

  getOpenPositions()  { return this.state.openPositions; }
  getStats()          { return this.state.stats; }
  getStrategyRules()  { return this.state.strategyRules; }
  getAllTrades()       { return this.state.trades; }
  getCoinMemory()     { return this.state.coinMemory; }
}

// ─── Utilities ─────────────────────────────────────────────────────────────────

function deepMerge(target, source) {
  const out = { ...target };
  for (const key of Object.keys(source)) {
    if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
      out[key] = deepMerge(target[key] || {}, source[key]);
    } else {
      out[key] = source[key];
    }
  }
  return out;
}

// ─── Copy trade tracking ──────────────────────────────────────────────────────

Memory.prototype.recordCopySignal = function({ action, tokenSymbol, tokenMint,
  whaleSolAmount, copySolAmount, pnlSol, pnlPct, txid, timestamp, skipped = false }) {

  if (!this.state.copyStats) {
    this.state.copyStats = {
      totalSignals: 0, totalCopied: 0, totalSkipped: 0,
      wins: 0, losses: 0, totalPnlSol: 0, avgWinPct: 0, avgLossPct: 0,
    };
  }
  if (!this.state.whaleSignals) this.state.whaleSignals = [];

  this.state.copyStats.totalSignals++;

  if (skipped) {
    this.state.copyStats.totalSkipped++;
  } else if (action === 'BUY') {
    this.state.copyStats.totalCopied++;
  } else if (action === 'SELL' && pnlSol !== undefined) {
    if (pnlSol >= 0) {
      this.state.copyStats.wins++;
      this.state.copyStats.avgWinPct =
        ((this.state.copyStats.avgWinPct * (this.state.copyStats.wins - 1)) + pnlPct) /
        this.state.copyStats.wins;
    } else {
      this.state.copyStats.losses++;
      this.state.copyStats.avgLossPct =
        ((this.state.copyStats.avgLossPct * (this.state.copyStats.losses - 1)) + pnlPct) /
        this.state.copyStats.losses;
    }
    this.state.copyStats.totalPnlSol += pnlSol;
  }

  this.state.whaleSignals.push({
    action, tokenSymbol, tokenMint,
    whaleSolAmount, copySolAmount, pnlSol, pnlPct,
    txid, skipped, timestamp: timestamp || Date.now(),
  });

  // Cap whale signal log at 200
  if (this.state.whaleSignals.length > 200) {
    this.state.whaleSignals = this.state.whaleSignals.slice(-200);
  }

  this.save();
};

Memory.prototype.getCopyStats = function() {
  return this.state.copyStats || {};
};

Memory.prototype.getWhaleSignals = function() {
  return this.state.whaleSignals || [];
};

// Build copy-trading context for Claude's learning system
Memory.prototype.getCopyLearningContext = function() {
  const cs = this.state.copyStats || {};
  const signals = (this.state.whaleSignals || []).slice(-20);
  if (!signals.length) return '';

  const completed = signals.filter(s => s.pnlSol !== undefined);
  const copyWinRate = cs.wins + cs.losses > 0
    ? ((cs.wins / (cs.wins + cs.losses)) * 100).toFixed(0)
    : 'N/A';

  let ctx = `\n── COPY TRADE PERFORMANCE (whale wallet) ──\n`;
  ctx += `Signals received: ${cs.totalSignals} | Copied: ${cs.totalCopied} | Skipped: ${cs.totalSkipped}\n`;
  ctx += `Copy win rate: ${copyWinRate}% | Copy P&L: ${cs.totalPnlSol?.toFixed(4) || 0} SOL\n`;
  if (cs.avgWinPct) ctx += `Avg copy win: +${cs.avgWinPct.toFixed(1)}% | Avg copy loss: ${cs.avgLossPct?.toFixed(1)}%\n`;

  if (completed.length) {
    ctx += `Recent copy outcomes:\n`;
    completed.slice(-8).forEach(s => {
      ctx += `  ${s.pnlSol >= 0 ? '✅' : '❌'} ${s.tokenSymbol}: ${s.pnlSol >= 0 ? '+' : ''}${s.pnlSol?.toFixed(4)} SOL (${s.pnlPct?.toFixed(1)}%)\n`;
    });
  }

  return ctx;
};

// ─── Per-wallet performance tracking ────────────────────────────────────────

Memory.prototype.recordWalletSignalOutcome = function({ address, name, tier, tokenSymbol, pnlSol, pnlPct, wasConsensus, consensusLevel }) {
  if (!this.state.walletPerformance) this.state.walletPerformance = {};
  if (!this.state.walletPerformance[address]) {
    this.state.walletPerformance[address] = {
      name, tier, signals: 0, copied: 0, wins: 0, losses: 0,
      totalPnlSol: 0, avgWinPct: 0, avgLossPct: 0, currentWeight: null,
    };
  }
  const wp = this.state.walletPerformance[address];
  wp.signals++;
  if (pnlSol !== undefined) {
    wp.copied++;
    wp.totalPnlSol += pnlSol;
    if (pnlSol >= 0) {
      wp.wins++;
      wp.avgWinPct = ((wp.avgWinPct * (wp.wins - 1)) + pnlPct) / wp.wins;
    } else {
      wp.losses++;
      wp.avgLossPct = ((wp.avgLossPct * (wp.losses - 1)) + pnlPct) / wp.losses;
    }
  }
  this.save();
};

// Compute dynamic weight for a wallet based on its actual performance
Memory.prototype.getDynamicWeight = function(address, baseWeight) {
  const wp = this.state.walletPerformance?.[address];
  if (!wp || wp.copied < 3) return baseWeight; // not enough data yet

  const winRate = wp.wins / wp.copied;
  // Scale: 0% WR → 0.1x base, 50% → 1x base, 80%+ → 1.5x base
  const multiplier = Math.max(0.1, Math.min(1.5, (winRate - 0.5) * 2 + 1));
  return +(baseWeight * multiplier).toFixed(3);
};

Memory.prototype.getWalletPerformanceContext = function() {
  const wp = this.state.walletPerformance || {};
  const entries = Object.entries(wp)
    .filter(([, v]) => v.copied >= 2)
    .sort(([, a], [, b]) => b.totalPnlSol - a.totalPnlSol);

  if (!entries.length) return '';

  let ctx = `\n── WALLET SIGNAL PERFORMANCE ──\n`;
  entries.slice(0, 10).forEach(([addr, v]) => {
    const wr = v.copied > 0 ? ((v.wins / v.copied) * 100).toFixed(0) : '?';
    ctx += `${v.name}(T${v.tier}): ${v.wins}W/${v.losses}L (${wr}%) | ${v.totalPnlSol >= 0 ? '+' : ''}${v.totalPnlSol.toFixed(4)} SOL\n`;
  });
  return ctx;
};
