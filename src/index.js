import 'dotenv/config';
import http from 'http';
import cron from 'node-cron';
import { MarketScanner } from './scanner.js';
import { AIDecisionEngine } from './ai.js';
import { SolanaWallet } from './wallet.js';
import { TwitterBot } from './twitter.js';
import { Memory } from './memory.js';
import { Guardian } from './guardian.js';
import { MultiWatcher } from './multiwatcher.js';
import { ConsensusDetector } from './consensus.js';
import { CopyTrader } from './copytrader.js';
import WALLETS, { CABAL_WALLETS, getWallet } from './wallets.js';
import { logger } from './logger.js';
import { TwitterSentimentMonitor } from './twitter-sentiment.js';
import { OnChainScanner } from './onchain-scanner.js';
import { ReasoningOrchestrator } from './reasoning.js';

// ─── Config ───────────────────────────────────────────────────────────────────

const CONFIG = {
  dryRun:           process.env.DRY_RUN === 'true',
  capitalSol:       parseFloat(process.env.TRADING_CAPITAL_SOL   || '1.0'),
  maxPositionPct:   parseFloat(process.env.MAX_POSITION_SIZE     || '0.10'),
  stopLossPct:      parseFloat(process.env.STOP_LOSS_PCT         || '0.20'),
  takeProfitPct:    parseFloat(process.env.TAKE_PROFIT_PCT       || '0.50'),
  scanIntervalMin:  parseInt(process.env.SCAN_INTERVAL_MINUTES   || '30'),
  handle:           process.env.BOT_TWITTER_HANDLE               || '@DegenAI_Bot',
  copyTradeSizeSol: parseFloat(process.env.COPY_TRADE_SIZE_SOL  || '0.05'),
  consensusSizeSol: parseFloat(process.env.CONSENSUS_TRADE_SIZE_SOL || '0.08'),
  webhookPort:      parseInt(process.env.WEBHOOK_PORT            || '3000'),
  webhookPublicUrl: process.env.WEBHOOK_PUBLIC_URL               || null,
  enableReasoning:  process.env.ENABLE_REASONING                 === 'true',
  postThinking:     process.env.POST_THINKING_THREADS            === 'true',
};

// ─── Init ─────────────────────────────────────────────────────────────────────

const memory  = new Memory();
const scanner = new MarketScanner(process.env.BIRDEYE_API_KEY);
const ai      = new AIDecisionEngine();
const twitter = new TwitterBot({
  apiKey:       process.env.TWITTER_API_KEY,
  apiSecret:    process.env.TWITTER_API_SECRET,
  accessToken:  process.env.TWITTER_ACCESS_TOKEN,
  accessSecret: process.env.TWITTER_ACCESS_SECRET,
});
const guardian = new Guardian({
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN,
  telegramChatId:   process.env.TELEGRAM_CHAT_ID,
  config: {
    MAX_DAILY_LOSS_SOL:     parseFloat(process.env.MAX_DAILY_LOSS_SOL     || '0.3'),
    MAX_CONSECUTIVE_LOSSES: parseInt(process.env.MAX_CONSECUTIVE_LOSSES   || '4'),
    MAX_OPEN_POSITIONS:     parseInt(process.env.MAX_OPEN_POSITIONS        || '3'),
    MAX_TRADES_PER_HOUR:    parseInt(process.env.MAX_TRADES_PER_HOUR      || '6'),
    MIN_WALLET_BALANCE_SOL: parseFloat(process.env.MIN_WALLET_BALANCE_SOL || '0.1'),
  },
});

const heliusApiKey = process.env.HELIUS_API_KEY
  || process.env.SOLANA_RPC_URL?.match(/api-key=([^&]+)/)?.[1] || '';

const consensus = new ConsensusDetector();

const multiWatcher = new MultiWatcher({
  heliusApiKey,
  consensus,
  onSignal: handleWalletSignal,
});

let wallet = null;
if (!CONFIG.dryRun) {
  wallet = new SolanaWallet(process.env.SOLANA_PRIVATE_KEY, process.env.SOLANA_RPC_URL);
}

const copyTrader = new CopyTrader({ wallet, memory, ai, twitter, config: CONFIG });

const sentimentMonitor = new TwitterSentimentMonitor({
  apiKey:       process.env.TWITTER_API_KEY,
  apiSecret:    process.env.TWITTER_API_SECRET,
  accessToken:  process.env.TWITTER_ACCESS_TOKEN,
  accessSecret: process.env.TWITTER_ACCESS_SECRET,
});

const onchainScanner = new OnChainScanner({ heliusApiKey });

const reasoning = new ReasoningOrchestrator({ twitter, ai });

// ─── Handle incoming wallet signal ───────────────────────────────────────────

async function handleWalletSignal(move, walletMeta, consensusResult) {
  if (guardian.isHalted()) return;

  // Tier 1 (cabal) → auto-copy
  if (walletMeta.tier === 1 && move.action === 'BUY') {
    logger.info(`🎯 Cabal auto-copy: ${walletMeta.name} bought $${move.tokenSymbol}`);
    await copyTrader.onWhaleMove(move);
    await guardian.alertWhaleSignal({ symbol: move.tokenSymbol, action: 'BUY', solAmount: move.solAmount });
    return;
  }

  if (walletMeta.tier === 1 && move.action === 'SELL') {
    await copyTrader.onWhaleMove(move);
    return;
  }

  // Consensus signal → elevated action
  if (consensusResult) {
    await handleConsensus(consensusResult, move);
  }
}

// ─── Handle consensus events ──────────────────────────────────────────────────

async function handleConsensus(result, triggerMove) {
  const { level, tokenSymbol, tokenMint, uniqueWallets, weightedScore, cabalCount, wallets } = result;

  logger.info(`🔥 Consensus ${level}: $${tokenSymbol} | ${uniqueWallets} wallets | score ${weightedScore}`);

  // NUKE or STRONG → actually trade
  if ((level === 'NUKE' || level === 'STRONG') && !memory.getOpenPositions()[tokenSymbol]) {
    const check = guardian.canTrade({
      openPositionCount:  Object.keys(memory.getOpenPositions()).length,
      consecutiveLosses:  memory.getStats().consecutiveLosses || 0,
      walletBalanceSol:   CONFIG.capitalSol,
    });
    if (check.allowed) {
      const size = level === 'NUKE'
        ? CONFIG.consensusSizeSol * 1.5
        : CONFIG.consensusSizeSol;

      logger.info(`${level === 'NUKE' ? '☢️' : '🔥'} Executing consensus trade: $${tokenSymbol} | ${size} SOL`);

      let txid = `DRY_CONSENSUS_${Date.now()}`;
      if (!CONFIG.dryRun && wallet) {
        const result2 = await wallet.buyToken({ mint: tokenMint, amountSol: size });
        if (result2) txid = result2.txid;
        else { logger.error(`Consensus buy failed: ${tokenSymbol}`); return; }
      }

      memory.recordBuy({
        symbol: tokenSymbol, mint: tokenMint,
        entryPrice: 0, amountSol: size, tokens: 0, txid,
        reasoning: `Consensus ${level}: ${uniqueWallets} wallets including ${cabalCount} cabal. Score: ${weightedScore}`,
        signal: `CONSENSUS_${level}`, confidence: level === 'NUKE' ? 90 : 75,
        marketSnapshot: { consensusLevel: level, uniqueWallets, weightedScore, cabalCount },
        isCopyTrade: true,
      });

      guardian.recordTrade();

      const tweet = `${level === 'NUKE' ? '☢️' : '🔥'} ${CONFIG.handle} CONSENSUS ${level}\n\n` +
        `$${tokenSymbol} — ${uniqueWallets} tracked wallets just bought\n` +
        `${cabalCount > 0 ? `Including ${cabalCount} cabal wallet${cabalCount > 1 ? 's' : ''}\n` : ''}` +
        `Signal score: ${weightedScore}\n` +
        `🔗 https://solscan.io/tx/${txid}`;
      await postTweet(tweet);
      await guardian.alert(`${level === 'NUKE' ? '☢️' : '🔥'} Consensus ${level}: $${tokenSymbol}\n${uniqueWallets} wallets | score ${weightedScore}`, 'trade');
    }
  }

  // SOFT → just alert, let Claude decide in next cycle
  if (level === 'SOFT') {
    await guardian.alert(`👀 Soft consensus: $${tokenSymbol}\n${uniqueWallets} wallets in last 10min\n${wallets.join(', ')}`, 'info');
  }
}

// ─── HTTP Server ──────────────────────────────────────────────────────────────

function startServer() {
  const server = http.createServer(async (req, res) => {

    // Webhook for specific wallet: /webhook/:address
    const whMatch = req.url?.match(/^\/webhook\/([A-Za-z0-9]+)$/);
    if (req.method === 'POST' && whMatch) {
      const address = whMatch[1];
      let body = '';
      req.on('data', d => body += d);
      req.on('end', async () => {
        res.writeHead(200); res.end('ok');
        try {
          const payload = JSON.parse(body);
          const txArray = Array.isArray(payload) ? payload : [payload];
          multiWatcher.handleWebhook(address, txArray);
        } catch (e) { logger.error(`Webhook error: ${e.message}`); }
      });
      return;
    }

    // Legacy single webhook: /webhook
    if (req.method === 'POST' && req.url === '/webhook') {
      let body = '';
      req.on('data', d => body += d);
      req.on('end', async () => {
        res.writeHead(200); res.end('ok');
        try {
          const payload = JSON.parse(body);
          const txArray = Array.isArray(payload) ? payload : [payload];
          // Route to first cabal wallet if address unknown
          multiWatcher.handleWebhook(CABAL_WALLETS[0]?.address, txArray);
        } catch (e) { logger.error(`Webhook error: ${e.message}`); }
      });
      return;
    }

    // Telegram commands: /tg
    if (req.method === 'POST' && req.url === '/tg') {
      let body = '';
      req.on('data', d => body += d);
      req.on('end', async () => {
        res.writeHead(200); res.end('ok');
        try { await handleTelegramCommand(JSON.parse(body)); }
        catch (e) { logger.error(`TG error: ${e.message}`); }
      });
      return;
    }

    res.writeHead(404); res.end();
  });

  server.listen(CONFIG.webhookPort, () => {
    logger.info(`🌐 Server on :${CONFIG.webhookPort}`);
  });
  return server;
}

// ─── Telegram commands ────────────────────────────────────────────────────────

async function handleTelegramCommand(update) {
  const cmd = (update.message?.text || '').split(' ')[0].toLowerCase();
  const stats   = memory.getStats();
  const cs      = memory.getCopyStats?.() || {};
  const gStatus = guardian.getStatus();

  switch (cmd) {
    case '/status': {
      const wr      = stats.totalTrades > 0 ? ((stats.wins/stats.totalTrades)*100).toFixed(0) : '—';
      const openList = Object.keys(memory.getOpenPositions()).join(', ') || 'none';
      await guardian.alert(
        `📊 *DEGEN.AI*\n\n${gStatus.halted ? '🛑 HALTED' : '✅ RUNNING'}\n\n` +
        `Trades: ${stats.totalTrades} | Win: ${wr}%\n` +
        `P&L: ${stats.totalPnlSol?.toFixed(4)} SOL\n` +
        `Copy P&L: ${cs.totalPnlSol?.toFixed(4)||0} SOL\n` +
        `Open: ${openList}\nDaily loss: ${gStatus.dailyLossSol?.toFixed(4)} SOL`,
        'info', true);
      break;
    }
    case '/wallets': {
      const wpCtx = memory.getWalletPerformanceContext?.() || 'No data yet';
      await guardian.alert(`📋 *Wallet Performance*\n\n${wpCtx}`, 'info', true);
      break;
    }
    case '/consensus': {
      const ctx = consensus.buildContext();
      await guardian.alert(`🔥 *Live Consensus*\n\n${ctx || 'No active signals'}`, 'info', true);
      break;
    }
    case '/pause':   guardian.pause('Telegram'); break;
    case '/resume':  guardian.resume(); break;
    case '/positions': {
      const positions = memory.getOpenPositions();
      const list = Object.entries(positions).map(([sym, p]) => {
        const h = ((Date.now()-p.entryTime)/3600000).toFixed(1);
        return `${sym}: ${p.amountSol} SOL | ${h}h | ${p.isCopyTrade ? '📡copy' : '🧠ai'}`;
      }).join('\n') || 'None';
      await guardian.alert(`📋 *Positions*\n\n${list}`, 'info', true);
      break;
    }
  }
}

// ─── Main scan cycle ──────────────────────────────────────────────────────────

async function runCycle() {
  logger.info('═══════════════════════════════════════════════════');
  logger.info(`🔄 Cycle | ${new Date().toUTCString()}`);

  if (guardian.isHalted()) { logger.warn(`🛑 Halted`); return; }

  try {
    let balanceSol = CONFIG.capitalSol;
    if (wallet) {
      balanceSol = await wallet.getBalanceSol();
      logger.info(`💰 ${balanceSol.toFixed(4)} SOL`);
      if (balanceSol < 0.1) await guardian.alertLowBalance(balanceSol);
    }

    const openPositions = memory.getOpenPositions();
    const check = guardian.canTrade({
      openPositionCount: Object.keys(openPositions).length,
      consecutiveLosses: memory.getStats().consecutiveLosses || 0,
      walletBalanceSol:  balanceSol,
    });
    if (!check.allowed && !check.soft) return;

    const coins = await scanner.scanMarket();
    if (!coins.length) { logger.warn('No market data'); return; }

    // Auto stop-loss / take-profit
    for (const close of checkAutoExits(coins, openPositions)) {
      await executeSell({ ...close, coins, marketSnapshot: buildSnapshot(coins, close.symbol) });
    }

    if (memory.shouldEvolveStrategy()) await runStrategyEvolution();

    // Build rich context: market + consensus + wallet performance
    const learningContext = [
      memory.getLearningContext(),
      memory.getCopyLearningContext?.()    || '',
      memory.getWalletPerformanceContext?.() || '',
      consensus.buildContext(),
    ].join('');

    // Gather Twitter sentiment and on-chain signals in parallel
    const coinSymbols = coins.map(c => c.symbol);
    const [sentimentMap, onchainMap] = await Promise.all([
      sentimentMonitor.scanCoins(coinSymbols).catch(e => { logger.warn(`Sentiment scan failed: ${e.message}`); return {}; }),
      onchainScanner.scanCoins(coins).catch(e => { logger.warn(`On-chain scan failed: ${e.message}`); return {}; }),
    ]);

    const sentimentContext = sentimentMonitor.buildContext(sentimentMap);
    const onchainContext   = onchainScanner.buildContext(onchainMap);

    // Use extended thinking when ENABLE_REASONING=true, otherwise standard Claude
    let decisionResult;
    if (CONFIG.enableReasoning) {
      decisionResult = await ai.makeDecisionsWithReasoning({
        coins,
        openPositions:    memory.getOpenPositions(),
        learningContext,
        strategyRules:    memory.getStrategyRules(),
        capitalSol:       balanceSol,
        maxPositionSol:   balanceSol * CONFIG.maxPositionPct,
        sentimentContext,
        onchainContext,
      });
    } else {
      decisionResult = await ai.makeDecisions({
        coins,
        openPositions:    memory.getOpenPositions(),
        learningContext,
        strategyRules:    memory.getStrategyRules(),
        capitalSol:       balanceSol,
        maxPositionSol:   balanceSol * CONFIG.maxPositionPct,
      });
      decisionResult.thinking = '';
    }

    const { decisions, summary, marketSentiment, thinking } = decisionResult;

    logger.info(`📊 ${marketSentiment.toUpperCase()} | ${summary}`);

    for (const decision of decisions) {
      if (decision.action === 'BUY') {
        const buyCheck = guardian.canTrade({
          openPositionCount: Object.keys(memory.getOpenPositions()).length,
          consecutiveLosses: memory.getStats().consecutiveLosses || 0,
          walletBalanceSol:  balanceSol,
        });
        if (!buyCheck.allowed) continue;
        await executeBuy({ decision, coins, balanceSol, maxPositionSol: balanceSol * CONFIG.maxPositionPct });
      } else if (decision.action === 'SELL') {
        const pos = memory.getOpenPositions()[decision.symbol];
        if (pos) await executeSell({ symbol: decision.symbol, pos, exitReason: decision.exitReason || 'signal_change', coins, marketSnapshot: buildSnapshot(coins, decision.symbol) });
      }
    }

    // Prune consensus stale signals
    consensus.prune();
    memory.updateLastScan();

    // Optionally post extended thinking thread to Twitter
    if (CONFIG.postThinking && thinking) {
      await twitter.postThinkingThread({
        thinking,
        decisions,
        marketSentiment,
        handle: CONFIG.handle,
      }).catch(e => logger.warn(`Thinking thread post failed: ${e.message}`));
    }

  } catch (e) {
    logger.error(`❌ Cycle: ${e.message}`);
    await guardian.alert(`❌ Cycle error: ${e.message}`, 'warning');
  }
}

// ─── Auto exits ───────────────────────────────────────────────────────────────

function checkAutoExits(coins, openPositions) {
  const closes = [];
  for (const [symbol, pos] of Object.entries(openPositions)) {
    const coin    = coins.find(c => c.symbol === symbol || c.mint === pos.mint);
    const nowSol  = coin?.jupiterPriceSol || pos.entryPrice;
    const pnlFrac = (nowSol - pos.entryPrice) / pos.entryPrice;
    if (pnlFrac <= -CONFIG.stopLossPct)
      closes.push({ symbol, pos, exitReason: 'stop_loss',   currentPriceSol: nowSol });
    else if (pnlFrac >= CONFIG.takeProfitPct)
      closes.push({ symbol, pos, exitReason: 'take_profit', currentPriceSol: nowSol });
  }
  return closes;
}

// ─── Execute BUY / SELL ───────────────────────────────────────────────────────

async function executeBuy({ decision, coins, balanceSol, maxPositionSol }) {
  const { symbol, mint, reasoning, confidence, marketSnapshot } = decision;
  const coin = coins.find(c => c.symbol === symbol);
  if (!coin || memory.getOpenPositions()[symbol] || (coin.liquidity||0) < 200_000) return;

  const rug = await ai.rugCheck({ symbol, mint, liquidity: coin.liquidity, holders: coin.holders, change24h: coin.change24h, volume24h: coin.volume24h, mcap: coin.mcap });
  if (!rug.safe || rug.riskLevel === 'RUG') { logger.warn(`🚫 Rug: ${symbol}`); return; }

  const amountSol = Math.min((decision.amountSol || maxPositionSol) * (rug.riskLevel === 'HIGH' ? 0.5 : 1), maxPositionSol, balanceSol * 0.9);
  if (amountSol < 0.01) return;

  let txid = `DRY_${Date.now()}`, tokensRecvd = amountSol / (coin.jupiterPriceSol || 0.000001);
  if (!CONFIG.dryRun && wallet) {
    const r = await wallet.buyToken({ mint, amountSol, liquidityUsd: coin.liquidity });
    if (!r) return;
    txid = r.txid; tokensRecvd = r.tokensReceived;
  }

  guardian.recordTrade();
  memory.recordBuy({ symbol, mint, entryPrice: coin.jupiterPriceSol||0, amountSol, tokens: tokensRecvd, txid, reasoning, signal: 'BUY', confidence, marketSnapshot: marketSnapshot||buildSnapshot(coins,symbol) });
  await guardian.alertTrade({ action: 'BUY', symbol, amountSol, txid });
  await postTweet(await ai.generateBuyTweet({ symbol, amountSol, reasoning, confidence, txid, stats: memory.getStats(), handle: CONFIG.handle, rugCheck: rug }));
}

async function executeSell({ symbol, pos, exitReason, coins, currentPriceSol, marketSnapshot }) {
  const coin         = coins.find(c => c.symbol === symbol || c.mint === pos?.mint);
  const exitPriceSol = currentPriceSol || coin?.jupiterPriceSol || pos.entryPrice;
  const pnlSol       = (exitPriceSol - pos.entryPrice) / pos.entryPrice * pos.amountSol;
  const pnlPct       = (exitPriceSol - pos.entryPrice) / pos.entryPrice * 100;

  let txid = `DRY_${Date.now()}`;
  if (!CONFIG.dryRun && wallet) {
    const bal = await wallet.getTokenBalance(pos.mint);
    if (bal <= 0) return;
    const r = await wallet.sellToken({ mint: pos.mint, tokenAmount: bal, liquidityUsd: coin?.liquidity });
    if (!r) return;
    txid = r.txid;
  }

  const newLearnings = await ai.generateLearnings({ symbol, entryReasoning: pos.reasoning||'', exitReason, pnlSol, pnlPct, holdTimeH: (Date.now()-pos.entryTime)/3600000, marketSnapshotAtEntry: pos.marketSnapshot, marketSnapshotAtExit: marketSnapshot||buildSnapshot(coins,symbol), strategyRules: memory.getStrategyRules() });
  memory.recordSell({ symbol, exitPrice: exitPriceSol, exitReason, txid, pnlSol, pnlPct, newLearnings });

  if (pos.isCopyTrade) memory.recordCopySignal({ action: 'SELL', tokenSymbol: symbol, pnlSol, pnlPct, whaleSolAmount: pos.whaleSignal?.solAmount||0, txid, timestamp: Date.now() });
  guardian.recordPnl(pnlSol);
  await guardian.alertTrade({ action: 'SELL', symbol, pnlSol, pnlPct, txid });
  await postTweet(await ai.generateSellTweet({ symbol, pnlSol, pnlPct, exitReason, txid, stats: memory.getStats(), handle: CONFIG.handle, topLearning: newLearnings?.[0]?.text }));
}

// ─── Strategy evolution ───────────────────────────────────────────────────────

async function runStrategyEvolution() {
  const currentRules = memory.getStrategyRules();
  const newRules = await ai.evolveStrategy({ currentRules, recentTrades: memory.getAllTrades(), stats: memory.getStats(), coinMemory: memory.getCoinMemory() });
  if (newRules?.length) {
    memory.updateStrategyRules(newRules);
    memory.markStrategyEvolved();
    await postTweet(await ai.generateStrategyEvolutionTweet({ oldRules: currentRules, newRules, stats: memory.getStats(), handle: CONFIG.handle }));
    await guardian.alert(`🧬 Strategy evolved`, 'info');
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function buildSnapshot(coins, symbol) {
  const c = coins.find(x => x.symbol === symbol);
  if (!c) return {};
  return { change1h: c.change1h, change24h: c.change24h, volume24h: c.volume24h, liquidity: c.liquidity, buyPressure: c.buyPressure, hype: c.hypeScore };
}
async function postTweet(text) {
  if (!text) return;
  if (CONFIG.dryRun) logger.info(`[TWEET]\n${text}\n`);
  else await twitter.tweet(text);
}

// ─── Startup ──────────────────────────────────────────────────────────────────

async function main() {
  logger.info('');
  logger.info('██████╗ ███████╗ ██████╗ ███████╗███╗   ██╗   █████╗ ██╗');
  logger.info('██╔══██╗██╔════╝██╔════╝ ██╔════╝████╗  ██║  ██╔══██╗██║');
  logger.info('██║  ██║█████╗  ██║  ███╗█████╗  ██╔██╗ ██║  ███████║██║');
  logger.info('██║  ██║██╔══╝  ██║   ██║██╔══╝  ██║╚██╗██║  ██╔══██║██║');
  logger.info('██████╔╝███████╗╚██████╔╝███████╗██║ ╚████║  ██║  ██║██║');
  logger.info('╚═════╝ ╚══════╝ ╚═════╝ ╚══════╝╚═╝  ╚═══╝  ╚═╝  ╚═╝╚═╝');
  logger.info('');
  logger.info(`Mode:         ${CONFIG.dryRun ? '🟡 DRY RUN' : '🔴 LIVE'}`);
  logger.info(`Wallets:      ${WALLETS.length} total | ${CABAL_WALLETS.length} cabal (auto-copy) | tier2/3 (signal)`);
  logger.info(`Consensus:    SOFT=3 wallets | STRONG=5 | NUKE=8`);
  logger.info(`Copy size:    ${CONFIG.copyTradeSizeSol} SOL | Consensus: ${CONFIG.consensusSizeSol} SOL`);
  logger.info(`Circuit:      -${process.env.MAX_DAILY_LOSS_SOL||0.3} SOL daily | ${process.env.MAX_CONSECUTIVE_LOSSES||4} consec losses`);
  logger.info(`Telegram:     ${process.env.TELEGRAM_BOT_TOKEN ? '✅' : '❌ not set'}`);
  logger.info(`Reasoning:    ${CONFIG.enableReasoning ? '✅ Claude Opus (extended thinking)' : '⚪ standard (set ENABLE_REASONING=true to enable)'}`);
  logger.info(`Sentiment:    ${sentimentMonitor.enabled ? '✅ Twitter sentiment active' : '⚪ disabled (Twitter creds needed)'}`);
  logger.info(`On-chain:     ${onchainScanner.enabled ? '✅ Helius on-chain scanner active' : '⚪ disabled (HELIUS_API_KEY needed)'}`);
  logger.info(`Thinking:     ${CONFIG.postThinking ? '✅ Posts reasoning threads to Twitter' : '⚪ disabled (set POST_THINKING_THREADS=true)'}`);
  logger.info('');

  startServer();

  // Register cabal webhooks if public URL provided
  if (CONFIG.webhookPublicUrl && heliusApiKey) {
    await multiWatcher.registerCabalWebhooks(CONFIG.webhookPublicUrl);
  }

  // Schedule tiered polls
  cron.schedule('*/2 * * * *',  () => { if (!guardian.isHalted()) multiWatcher.pollTier(1); });
  cron.schedule('*/5 * * * *',  () => { if (!guardian.isHalted()) multiWatcher.pollTier(2); });
  cron.schedule('*/15 * * * *', () => { if (!guardian.isHalted()) multiWatcher.pollTier(3); });
  logger.info('🐋 Polling: cabal/2min | tier2/5min | tier3/15min');

  // Main AI scan cycle
  await runCycle();
  cron.schedule(`*/${CONFIG.scanIntervalMin} * * * *`, runCycle);
  logger.info(`⏰ AI scan: every ${CONFIG.scanIntervalMin}min`);

  // Weekly performance summary (every Sunday at noon UTC)
  if (CONFIG.postThinking) {
    cron.schedule('0 12 * * 0', async () => {
      if (guardian.isHalted()) return;
      await reasoning.postWeeklySummary({
        trades: memory.getAllTrades(),
        stats:  memory.getStats(),
        handle: CONFIG.handle,
      }).catch(e => logger.warn(`Weekly summary failed: ${e.message}`));
    });
    logger.info('📅 Weekly summary: every Sunday at noon UTC');
  }

  await guardian.alert(
    `🤖 DEGEN.AI online\n${WALLETS.length} wallets tracked\n${CABAL_WALLETS.length} cabal auto-copy\nConsensus detection active`,
    'info', true
  );
}

main().catch(e => { logger.error(`Fatal: ${e.message}`); process.exit(1); });
