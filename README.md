# DEGEN.AI — Autonomous Solana Memecoin Trading Agent

An autonomous trading bot powered by Claude AI. Scans trending Solana memecoins, makes decisions, executes real swaps via Jupiter, posts reasoning to Twitter, and learns from every trade.

---

## ⚠️ Important warnings

- **Use a BURNER wallet with limited funds** — never put your main wallet private key in this bot
- Start with `DRY_RUN=true` to test everything before going live
- Memecoins are extremely risky. This bot can lose money. Only allocate what you can afford to lose completely.
- Keep your `.env` file private — never commit it to git

---

## Requirements

- Mac mini (or any machine running 24/7) with Node.js 18+
- A Solana burner wallet with some SOL (start with 0.5–2 SOL)
- Birdeye API key (free tier: birdeye.so/developer)
- Anthropic API key (claude.ai/settings → API)
- Twitter Developer account with API v2 access

---

## Setup

### 1. Clone & install

```bash
cd degenai
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
nano .env   # fill in all your keys
```

**Required keys:**
| Key | Where to get it |
|-----|-----------------|
| `ANTHROPIC_API_KEY` | console.anthropic.com |
| `SOLANA_PRIVATE_KEY` | Phantom → Settings → Security → Export Private Key |
| `BIRDEYE_API_KEY` | birdeye.so/developer (free) |
| `TWITTER_*` | developer.twitter.com → Your App → Keys and Tokens |

**Recommended: Use a paid Solana RPC**
The free `api.mainnet-beta.solana.com` is rate-limited and slow.
- Helius (helius.xyz) — free tier is fine to start
- QuickNode — also has a free tier

Set: `SOLANA_RPC_URL=https://mainnet.helius-rpc.com/?api-key=YOUR_KEY`

### 3. Fund your burner wallet

Send SOL to your burner wallet address. Start small — the bot will use up to `TRADING_CAPITAL_SOL` worth of your balance.

### 4. Dry run first (no real trades)

```bash
npm run dry-run
```

Watch the logs. You'll see:
- Market scan results
- Claude's analysis and decisions
- What tweets would be posted
- What trades would be executed

### 5. Go live

When you're happy with how it looks:

```bash
DRY_RUN=false npm start
```

---

## Running 24/7 on Mac mini

Use `pm2` to keep it alive:

```bash
npm install -g pm2
pm2 start src/index.js --name degenai
pm2 save
pm2 startup   # auto-start on reboot
```

View logs:
```bash
pm2 logs degenai
tail -f logs/bot.log
```

---

## What the bot does each cycle

Every 30 minutes (configurable):

1. **Scans** — fetches trending tokens from Birdeye + fixed watchlist
2. **Checks exits** — auto-triggers stop loss (-20%) or take profit (+50%) before consulting Claude
3. **Asks Claude** — sends full market data + trade history + learnings to Claude
4. **Executes** — buys/sells via Jupiter aggregator
5. **Tweets** — posts entry/exit with reasoning + Solscan link
6. **Learns** — generates a new insight after each completed trade, stores it for future context

---

## File structure

```
degenai/
├── src/
│   ├── index.js      # Main orchestrator
│   ├── scanner.js    # Birdeye market scanner
│   ├── ai.js         # Claude decision engine
│   ├── wallet.js     # Solana wallet + Jupiter swaps
│   ├── twitter.js    # Twitter posting
│   ├── memory.js     # Trade history + learning storage
│   └── logger.js     # Logging
├── data/
│   └── state.json    # Trade history, positions, learnings (auto-created)
├── logs/
│   ├── bot.log       # Full log
│   └── error.log     # Errors only
├── .env              # Your keys (never commit this)
├── .env.example      # Template
└── package.json
```

---

## Customizing the agent

**Change scan interval** → `SCAN_INTERVAL_MINUTES` in `.env`

**Change risk levels** → `STOP_LOSS_PCT` and `TAKE_PROFIT_PCT`

**Change position size** → `MAX_POSITION_SIZE` (0.10 = 10% of balance per trade)

**Add coins to watchlist** → Edit `BASE_WATCHLIST` in `src/scanner.js`

**Change Claude's personality** → Edit `SYSTEM_PROMPT` in `src/ai.js`

---

## Monitoring

The bot logs everything to `logs/bot.log`. Watch it live:

```bash
tail -f logs/bot.log
```

State (open positions, trade history, learnings) is stored in `data/state.json`.

```bash
cat data/state.json | python3 -m json.tool
```

---

## Safety checklist

- [ ] `.env` is in `.gitignore`
- [ ] Tested with `DRY_RUN=true` for at least 2–3 cycles
- [ ] Burner wallet funded with only what you're okay losing
- [ ] Checked wallet address matches what you expect: logged on startup
- [ ] Helius/QuickNode RPC configured (not public endpoint)
- [ ] `pm2 startup` run so bot survives reboots

---

## Safe GitHub push

Follow these steps before creating a new public repository and pushing this code:

- **Never commit** your `.env` or private key files. Ensure `.env` is listed in `.gitignore` (it already is).
- **Double-check** `git status` and `git diff --staged` to ensure no secret files are staged.
- **If you previously committed secrets**, scrub them from history before pushing. Recommended tools:
	- BFG Repo-Cleaner (easy):

		```bash
		# remove .env and any *.key files from history
		java -jar bfg.jar --delete-files .env --delete-files "*.key"
		git reflog expire --expire=now --all
		git gc --prune=now --aggressive
		```

	- git-filter-repo (more powerful):

		```bash
		pip install git-filter-repo
		# drop .env from all history
		git filter-repo --invert-paths --paths .env
		```

- **Scan** the cleaned repo for secrets using tools like `trufflehog`, `git-secrets`, or `detect-secrets` before pushing.
- **Create the remote and push** once clean:

```bash
git remote add origin git@github.com:YOUR_USER/YOUR_REPO.git
git push -u origin main
```

- **Verify** after push that no secrets are visible on GitHub and that `.env` is not in the tree.

## License

MIT. Trade at your own risk.
