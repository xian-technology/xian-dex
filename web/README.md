# SnakX — Xian DEX Web

A modern, dark-first web frontend for the `con_dex` / `con_pairs` AMM
contracts in this package. Mirrors the conventions of the rest of the Xian
ecosystem (`@xian-tech/client`, the wallet connection of `@xian-tech/web-kit`,
Vite + React 19 + TypeScript, no Tailwind).

## Stack

- **Vite 8** + **React 19** + **TypeScript** strict mode
- **`@xian-tech/client`** for ABCI reads, simulation, token metadata, and
  balances
- **`@xian-tech/dex`** through its Xian VM v2 adapter for
  deterministic exact-in route quotes, price impact, slippage/deadline, and
  approval/swap call planning. Swaps and liquidity operations carry decimal
  text from entry to wallet signing. The quote uses each token's exported
  precision. The swap review shows the exact minimum output; it rounds the
  other amounts, with the exact ones in their tooltips.
  Limited approvals cover the requested amount.
- **`@xian-tech/web-kit`** — wallet writes go through the browser extension or
  a wallet on the phone (`xian_sendCall`, `xian_requestAccounts`, etc.)
- **react-router-dom 7** for routing
- **lucide-react** icons
- Pure CSS (custom design tokens, glass cards, gradient accents)

## Pages

| Route | Purpose |
| --- | --- |
| `/swap` | Quote and execute swaps. Auto-detects fee-on-transfer source tokens and routes through the supporting path. Live execution impact relative to the pool's spot price, slippage, deadline, and approval handling. |
| `/pools` | Searchable, sortable list of every pair (`con_pairs.pairs_num`). Per-pair card with reserves and mid-prices. |
| `/pools/:id` | Pair detail: reserves, prices, k = x·y, your LP balance and pool share, underlying token amounts. |
| `/liquidity` | Add/remove liquidity. Auto-derives the optimal second amount for existing pairs, supports new-pair creation, lists only the connected account's positive LP positions for removal, offers exact Max/percentage removal controls, and approves `con_dex` on the pair-bound LP token before removal. |
| `/portfolio` | All token balances (via `XianClient.getTokenBalances`) plus every LP position and your share of each pool. |

## Wallet integration

Reads use a shared `XianClient` (RPC URL configurable in the Settings modal,
persisted in `localStorage`). Writes are delegated to the connected wallet
through `xian_sendCall`: the browser extension or, over WalletConnect, a wallet
on the phone. The wallet
signs and broadcasts. Each call specifies the chain ID from the configured
RPC. The app records the transaction hash as soon as the wallet returns it
and checks for a matching committed receipt on that RPC. Approvals must
commit successfully before a dependent liquidity action can continue.

The header connects and disconnects the wallet. Account / chain change events
are observed. `VITE_WALLETCONNECT_PROJECT_ID` replaces the shared Xian project
ID at build time; set it empty to offer only the extension, and the header then
shows a "No wallet" chip when it is missing.

```mermaid
flowchart LR
  Page["Swap, pools, liquidity, or portfolio page"] --> Client["Shared XianClient"]
  Page --> WalletHook["useWallet hook"]
  Client --> Reads["ABCI reads and simulations"]
  WalletHook --> Provider["window.xian.provider"]
  Provider --> Writes["xian_sendCall writes"]
  Reads --> Node["Xian node"]
  Writes --> Node
  Settings["Settings modal"] --> Client
```

## Local development

```bash
npm install
npm run dev    # http://localhost:5173
npm run build  # tsc -b && vite build → dist/
```

The default RPC is `http://127.0.0.1:26657`. Override it from the Settings
modal in the UI (the value is saved per-browser).

For a hosted build, set `VITE_XIAN_RPC_URL` to the operator's HTTPS RPC URL
when running `npm run build`. Optionally set `VITE_XIAN_NETWORK_LABEL` to a
visible network label, such as `Community testnet · Test tokens only`.
`VITE_XIAN_TOKEN_CONTRACTS` accepts comma-separated deployed token contract names
to include in the picker alongside XIAN. Metadata is read from the configured
chain; duplicates and invalid contract names are ignored.
These are public build settings; never put private keys in Vite variables.
Existing browser RPC preferences still override the build default. Serve
`dist/` with an SPA fallback to `index.html`, and configure a matching network
in the browser wallet before sending transactions.

Send the security headers with every page, so that it runs only its own scripts
and no other site can put it into a frame. Netlify and Cloudflare Pages read them
from `dist/_headers`; for nginx, include `nginx.conf` in the `server` block.

## Layout

```
src/
  App.tsx, main.tsx
  routes/
    Swap.tsx
    Pools.tsx
    PairDetail.tsx
    Liquidity.tsx
    Portfolio.tsx
  components/
    Header.tsx
    SettingsModal.tsx
    TokenSelectorModal.tsx
    TokenIcon.tsx
    Toasts.tsx
  hooks/
    useWallet.ts        # window.xian.provider lifecycle
    useSettings.ts      # slippage / deadline / persistence
    useToasts.tsx       # tx status + error notifications
  lib/
    xian.ts             # XianClient factory + RPC config
    wallet.ts           # wallet helpers (sendCall, etc.)
    dex.ts              # contract reads/writes (pairs, quotes, swap, LP)
    tokens.ts           # token metadata + custom token registry
    constants.ts        # contract names, defaults, storage keys
    format.ts           # number / address / percent formatting
  styles/
    app.css             # design tokens + every component style
```

## Notes on the contracts

- `con_dex` is the router; `con_pairs` is the factory and reserve store. Each
  pair's bound LP-token contract owns its account balances and approvals; the
  frontend reads that token for LP positions.
- `removeLiquidity` requires the user to first call
  `<lpToken>.approve(amount, to="con_dex")` on the pair-bound LP token so the
  router can pull LP from them. Resolve `<lpToken>` from
  `con_pairs.pairs[pair_id, "lpToken"]`; the Liquidity page handles both steps
  automatically before the remove call.
- Trade fee is 30 bps by default; signers flagged via
  `set_zero_fee_trader` get 0%. The Swap page calls `getTradeFeeBps` and
  shows a "0% fee" badge when applicable.
- The router sets `fee_on_transfer_tokens[token]` when less of a token arrives
  than was sent. For a flagged token the node simulates the trade, so the quote
  and the minimums include the token's fee.

## Status

`candidate` — full feature set:

- Multi-hop swap routing (DFS up to `DEFAULT_MAX_HOPS` of `@xian-tech/dex`, scored by output) with a
  pair-cache and the route visualised in the quote panel.
- Auto-selection between the plain and `SupportingFeeOnTransferTokens`
  router entrypoints based on whether src or dest tokens are flagged.
  Trades are blocked when an intermediate token is fee-on-transfer (the
  contract rejects them in either route).
- Add / remove liquidity with auto-derived second amount, new-pool
  creation, router approvals, and pair-bound LP-token approval for removal.
- Portfolio with token balances and every LP position.
- Candlestick chart on the pair detail page (TradingView
  `lightweight-charts` over the node's `/dex_candles` BDS endpoint):
  1m–1W intervals, volume histogram, crosshair OHLC legend, invertible
  price axis, and a tail poll every 10 seconds after the previous one
  finishes. Panning left or choosing **Load older candles** follows the
  BDS cursor and keeps the current candles in view. Candles show indexed
  trade prices and volume, with one whitespace slot per idle period.
  The chart shows the latest trade's block time and keeps the last
  loaded data visible when a refresh fails.
  Pool cards keep the lightweight reserve-poll sparkline.
- Persistent transaction history drawer (last 50 actions) with status,
  contract.function, age, and a copyable transaction hash. A pending action
  with a hash keeps its pending status through RPC outages and missing
  receipts so it can settle when the matching receipt becomes available.

Possible future work: cross-tab tx-status sync via storage events,
per-pair volume/APR derived from `Swap` events, and a notification when a
queued tx confirms while the user navigates elsewhere.
