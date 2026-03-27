import {
  Connection, Keypair, PublicKey,
  VersionedTransaction, LAMPORTS_PER_SOL,
  TransactionMessage, SystemProgram,
} from '@solana/web3.js';
import { getAssociatedTokenAddress } from '@solana/spl-token';
import bs58 from 'bs58';
import axios from 'axios';
import { logger } from './logger.js';

const JUPITER_QUOTE_API = 'https://quote-api.jup.ag/v6/quote';
const JUPITER_SWAP_API  = 'https://quote-api.jup.ag/v6/swap';
const JITO_BLOCK_ENGINE = 'https://mainnet.block-engine.jito.labs.io/api/v1/bundles';
const SOL_MINT          = 'So11111111111111111111111111111111111111112';
const LAMPORTS          = LAMPORTS_PER_SOL;

const JITO_TIP_ACCOUNTS = [
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5',
  'HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe',
  'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY',
  'ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt13iQ32Re',
];

// ── Hard limits — these CANNOT be overridden by Claude or any config ──────────
const HARD_LIMITS = {
  MAX_SINGLE_TX_SOL:   0.5,    // no single swap can exceed this regardless of position size
  MAX_PRICE_IMPACT_PCT: 5,     // abort if Jupiter says impact > 5%
  MIN_SOL_RECEIVED:    0.005,  // if a sell would return less than this, abort — likely bad quote
  MAX_SLIPPAGE_BPS:    800,    // never set slippage above 8% no matter what
  RESERVE_SOL:         0.05,   // always keep this in wallet for gas — never trade it
};

export class SolanaWallet {
  constructor(privateKeyBase58, rpcUrl) {
    this.keypair    = Keypair.fromSecretKey(bs58.decode(privateKeyBase58));
    this.connection = new Connection(rpcUrl, 'confirmed');
    this.publicKey  = this.keypair.publicKey;
    this._slippageHistory = [];

    logger.info(`🔑 Wallet: ${this.publicKey.toBase58()}`);
    logger.info(`🛡️  Execution: Jito bundles + hard tx limits`);
    logger.info(`🔒 Hard limits: max ${HARD_LIMITS.MAX_SINGLE_TX_SOL} SOL/tx, max ${HARD_LIMITS.MAX_PRICE_IMPACT_PCT}% impact, ${HARD_LIMITS.RESERVE_SOL} SOL reserved`);
  }

  async getBalanceSol() {
    const lamports = await this.connection.getBalance(this.publicKey);
    return lamports / LAMPORTS;
  }

  async getTokenBalance(mintAddress) {
    try {
      const mint = new PublicKey(mintAddress);
      const ata  = await getAssociatedTokenAddress(mint, this.publicKey);
      const info = await this.connection.getTokenAccountBalance(ata);
      return parseFloat(info.value.uiAmount || 0);
    } catch {
      return 0;
    }
  }

  // ── BUY — multiple guardrails before touching chain ───────────────────────

  async buyToken({ mint, amountSol, liquidityUsd = 0 }) {

    // ── Guardrail 1: hard cap per transaction ────────────────────────────────
    if (amountSol > HARD_LIMITS.MAX_SINGLE_TX_SOL) {
      logger.warn(`🔒 Hard cap: requested ${amountSol} SOL exceeds max ${HARD_LIMITS.MAX_SINGLE_TX_SOL} — capping`);
      amountSol = HARD_LIMITS.MAX_SINGLE_TX_SOL;
    }

    // ── Guardrail 2: ensure we keep gas reserve ──────────────────────────────
    const balance = await this.getBalanceSol();
    const safeMax = balance - HARD_LIMITS.RESERVE_SOL;
    if (amountSol > safeMax) {
      logger.warn(`🔒 Reserve guard: capping ${amountSol} → ${safeMax.toFixed(4)} SOL (keeping ${HARD_LIMITS.RESERVE_SOL} for gas)`);
      amountSol = safeMax;
    }
    if (amountSol < 0.001) {
      logger.warn(`🔒 Amount too small after caps (${amountSol} SOL) — aborting`);
      return null;
    }

    const slippageBps = this._adaptiveSlippage(mint, liquidityUsd, 'buy');
    const lamports    = Math.floor(amountSol * LAMPORTS);

    logger.info(`🛒 BUY ${mint} | ${amountSol} SOL | slippage ${slippageBps}bps`);

    const quote = await this._getQuote({ inputMint: SOL_MINT, outputMint: mint, amount: lamports, slippageBps });
    if (!quote) return null;

    // ── Guardrail 3: price impact check ─────────────────────────────────────
    const priceImpact = parseFloat(quote.priceImpactPct || 0);
    if (priceImpact > HARD_LIMITS.MAX_PRICE_IMPACT_PCT) {
      logger.warn(`🔒 Price impact too high: ${priceImpact.toFixed(2)}% > ${HARD_LIMITS.MAX_PRICE_IMPACT_PCT}% limit — aborting`);
      return null;
    }

    // ── Guardrail 4: sanity check outAmount is non-zero ─────────────────────
    const tokensOut = parseInt(quote.outAmount || 0);
    if (tokensOut <= 0) {
      logger.warn(`🔒 Quote returned 0 tokens out — aborting`);
      return null;
    }

    logger.info(`📊 Quote: ${lamports} lamports → ${tokensOut} tokens | impact ${priceImpact.toFixed(3)}%`);

    const txid = await this._executeWithJito(quote, slippageBps);
    if (!txid) return null;

    this._recordSlippage(mint, slippageBps, priceImpact);
    return { txid, amountSol, tokensReceived: tokensOut, priceImpact };
  }

  // ── SELL — validate we're not selling into a bad quote ───────────────────

  async sellToken({ mint, tokenAmount, liquidityUsd = 0 }) {

    // ── Guardrail 1: verify tokenAmount is real ──────────────────────────────
    if (!tokenAmount || tokenAmount <= 0) {
      logger.warn(`🔒 Invalid token amount: ${tokenAmount} — aborting sell`);
      return null;
    }

    // ── Guardrail 2: cross-check with actual on-chain balance ────────────────
    const actualBalance = await this.getTokenBalance(mint);
    if (actualBalance <= 0) {
      logger.warn(`🔒 On-chain token balance is 0 for ${mint} — aborting sell`);
      return null;
    }
    // Use min of requested vs actual to prevent selling more than we have
    const safeAmount = Math.min(tokenAmount, actualBalance);
    if (safeAmount < tokenAmount) {
      logger.warn(`🔒 Capping sell: requested ${tokenAmount} but only have ${actualBalance} on-chain`);
    }

    const slippageBps = Math.min(
      this._adaptiveSlippage(mint, liquidityUsd, 'sell'),
      HARD_LIMITS.MAX_SLIPPAGE_BPS
    );
    const decimals  = await this._getTokenDecimals(mint);
    const rawAmount = Math.floor(safeAmount * Math.pow(10, decimals));

    logger.info(`💸 SELL ${mint} | ${safeAmount} tokens | slippage ${slippageBps}bps`);

    const quote = await this._getQuote({ inputMint: mint, outputMint: SOL_MINT, amount: rawAmount, slippageBps });
    if (!quote) return null;

    const solOut = parseInt(quote.outAmount || 0) / LAMPORTS;

    // ── Guardrail 3: minimum receivable check — catches bad/manipulated quotes
    if (solOut < HARD_LIMITS.MIN_SOL_RECEIVED) {
      logger.warn(`🔒 Quote returns only ${solOut.toFixed(6)} SOL — likely bad quote, aborting sell`);
      return null;
    }

    // ── Guardrail 4: price impact on sell ───────────────────────────────────
    const priceImpact = parseFloat(quote.priceImpactPct || 0);
    if (priceImpact > HARD_LIMITS.MAX_PRICE_IMPACT_PCT * 2) {
      // Sells get 2x the impact budget since we have to exit regardless
      logger.warn(`🔒 Sell impact very high: ${priceImpact.toFixed(2)}% — proceeding but flagging`);
    }

    logger.info(`📊 Quote: ${rawAmount} tokens → ${solOut.toFixed(4)} SOL | impact ${priceImpact.toFixed(2)}%`);

    const txid = await this._executeWithJito(quote, slippageBps);
    if (!txid) return null;

    return { txid, solReceived: solOut };
  }

  // ── Jito bundle execution ─────────────────────────────────────────────────

  async _executeWithJito(quoteResponse, slippageBps, attempt = 1) {
    const MAX_ATTEMPTS = 3;
    const tipLamports  = Math.floor(0.001 * LAMPORTS * Math.pow(2, attempt - 1));
    const tipAccount   = JITO_TIP_ACCOUNTS[Math.floor(Math.random() * JITO_TIP_ACCOUNTS.length)];

    try {
      const { data: swapData } = await axios.post(JUPITER_SWAP_API, {
        quoteResponse,
        userPublicKey:             this.publicKey.toBase58(),
        wrapAndUnwrapSol:          true,
        dynamicComputeUnitLimit:   true,
        prioritizationFeeLamports: tipLamports,
      }, { timeout: 15000 });

      const swapTxBuf = Buffer.from(swapData.swapTransaction, 'base64');
      const swapTx    = VersionedTransaction.deserialize(swapTxBuf);
      swapTx.sign([this.keypair]);

      const tipTx = await this._buildTipTx(tipAccount, tipLamports);
      const bundle = [
        Buffer.from(swapTx.serialize()).toString('base64'),
        Buffer.from(tipTx.serialize()).toString('base64'),
      ];

      logger.info(`🚀 Jito bundle attempt ${attempt} | tip ${(tipLamports / LAMPORTS).toFixed(4)} SOL`);

      const { data: bundleResp } = await axios.post(JITO_BLOCK_ENGINE, {
        jsonrpc: '2.0', id: 1,
        method: 'sendBundle',
        params: [bundle],
      }, { timeout: 20000 });

      if (bundleResp.error) throw new Error(`Jito: ${JSON.stringify(bundleResp.error)}`);

      const bundleId = bundleResp.result;
      logger.info(`📦 Bundle: ${bundleId}`);

      const txid = await this._confirmBundle(bundleId, swapTx);
      if (txid) {
        logger.info(`✅ https://solscan.io/tx/${txid}`);
        return txid;
      }

      if (attempt < MAX_ATTEMPTS) {
        logger.warn(`Bundle not confirmed — retrying (attempt ${attempt + 1})`);
        await sleep(2000);
        return this._executeWithJito(quoteResponse, slippageBps, attempt + 1);
      }

      logger.error('All Jito attempts failed — falling back to standard RPC');
      return this._executeStandard(swapTx);

    } catch (e) {
      logger.error(`Jito error attempt ${attempt}: ${e.message}`);
      if (attempt < MAX_ATTEMPTS) {
        await sleep(2000);
        return this._executeWithJito(quoteResponse, slippageBps, attempt + 1);
      }
      return null;
    }
  }

  async _buildTipTx(tipAccount, tipLamports) {
    const { blockhash } = await this.connection.getLatestBlockhash();
    const msg = new TransactionMessage({
      payerKey:        this.publicKey,
      recentBlockhash: blockhash,
      instructions: [SystemProgram.transfer({
        fromPubkey: this.publicKey,
        toPubkey:   new PublicKey(tipAccount),
        lamports:   tipLamports,
      })],
    }).compileToV0Message();
    const tx = new VersionedTransaction(msg);
    tx.sign([this.keypair]);
    return tx;
  }

  async _confirmBundle(bundleId, swapTx, attempts = 0) {
    if (attempts > 12) return null;
    await sleep(2000);
    try {
      const sig    = bs58.encode(swapTx.signatures[0]);
      const status = await this.connection.getSignatureStatus(sig, { searchTransactionHistory: true });
      const conf   = status?.value?.confirmationStatus;
      if (conf === 'confirmed' || conf === 'finalized') return sig;
    } catch {}
    return this._confirmBundle(bundleId, swapTx, attempts + 1);
  }

  async _executeStandard(tx) {
    try {
      const txid = await this.connection.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
      await this.connection.confirmTransaction(txid, 'confirmed');
      logger.info(`✅ Standard TX: ${txid}`);
      return txid;
    } catch (e) {
      logger.error(`Standard fallback failed: ${e.message}`);
      return null;
    }
  }

  _adaptiveSlippage(mint, liquidityUsd, side) {
    let bps = side === 'sell' ? 200 : 150;
    if (liquidityUsd < 100_000)        bps = side === 'sell' ? 500 : 400;
    else if (liquidityUsd < 300_000)   bps = side === 'sell' ? 300 : 250;
    else if (liquidityUsd > 2_000_000) bps = side === 'sell' ? 100 : 80;

    const history = this._slippageHistory.filter(h => h.mint === mint);
    if (history.length >= 2) {
      const avgActual = history.reduce((s, h) => s + h.actual, 0) / history.length;
      if (avgActual > bps * 1.5) bps = Math.floor(bps * 1.3);
    }

    return Math.min(bps, HARD_LIMITS.MAX_SLIPPAGE_BPS);
  }

  _recordSlippage(mint, requested, actual) {
    this._slippageHistory.push({ mint, requested, actual: actual * 100, ts: Date.now() });
    if (this._slippageHistory.length > 100) this._slippageHistory.shift();
  }

  async _getQuote({ inputMint, outputMint, amount, slippageBps }) {
    try {
      const res = await axios.get(JUPITER_QUOTE_API, {
        params: { inputMint, outputMint, amount, slippageBps, onlyDirectRoutes: false },
        timeout: 10000,
      });
      return res.data;
    } catch (e) {
      logger.error(`Jupiter quote failed: ${e.response?.data?.error || e.message}`);
      return null;
    }
  }

  async _getTokenDecimals(mintAddress) {
    try {
      const info = await this.connection.getParsedAccountInfo(new PublicKey(mintAddress));
      return info.value?.data?.parsed?.info?.decimals ?? 6;
    } catch {
      return 6;
    }
  }

  getSlippageStats() {
    if (!this._slippageHistory.length) return null;
    const avg = this._slippageHistory.reduce((s, h) => s + h.actual, 0) / this._slippageHistory.length;
    return { count: this._slippageHistory.length, avgActualBps: avg.toFixed(1) };
  }

  getHardLimits() { return { ...HARD_LIMITS }; }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
