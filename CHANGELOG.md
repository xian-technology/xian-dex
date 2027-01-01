# Changelog

The headings set the next version, see the
[changelog rules](https://github.com/xian-technology/xian-meta/blob/main/docs/REPO_CONVENTIONS.md#changelog).
Earlier releases are on [GitHub](https://github.com/xian-technology/xian-dex/releases).

## Unreleased

## 0.4.0 - 2027-01-01

### Breaking

- Use each pair at most once per route. Quotes and swaps reject repeated
  pairs with `SNAKX: INVALID_PATH`, even in reverse. You can still return
  to the starting token through distinct pairs.

### Fixed

- The bundle's source revision now reproduces all four advertised contract hashes.
- Swaps and liquidity operations refuse blank recipients even if a token
  accepts them. LP accounts and exchange owners must also be nonblank.
- The router and helper refuse transfers that charge the sender more
  than the agreed input. Fees deducted from the amount received still work.
- A swap or withdrawal can no longer charge the remaining liquidity
  providers an extra fee when the pool sends out tokens.
- `getAmountIn` finds the cheapest sufficient input even when rounding
  makes the next larger input miss the target. Large valid quotes no
  longer overflow while converting to 30-decimal units.
- The swap helper leaves fractions below the source token's precision
  with the seller. It reverses the trade if a transfer fee would leave
  unspent tokens in the helper.

## 0.3.0 - 2026-12-28

### Added

- SnakX works with a wallet on the phone through WalletConnect.
- The owner can hand the DEX over to a successor, who has to accept.
- The contracts take their owner when they are deployed, so they can be part
  of a genesis.
- The router notices by itself that a token takes a fee on transfers.
- Security headers for the website: ready files for Netlify, Cloudflare Pages
  and nginx.

### Changed

- SnakX shows only token logos that are stored on the chain, and a letter
  otherwise. A logo on another server told its owner who looks at the token.
- A swap supplies 10 chi more than its simulated cost, because swaps that land
  first can raise it.
- `registerLpToken` accepts only an unchanged `con_lp_token` that `con_pairs`
  mints. With another LP token the owner of the DEX could empty a new pair.

### Fixed

- A comma typed into an amount or the slippage shows as a point at once. SnakX
  explains why it refuses a pasted amount with a comma.
- The swap review writes the fee in English like the rest of SnakX. In a German
  browser 1,234 chi was "1.234".
- Adding liquidity with a fee token takes only the matching amount of the
  other token.
- SnakX quotes and trades fee tokens with the amount that arrives. These
  trades failed with the usual slippage setting.
- SnakX no longer chooses a route through a token that takes a fee on transfers.
  The router refuses it, so a pair could not be traded while such a route
  promised the most.
- SnakX no longer says that a transaction failed when the wallet gave no answer
  or no block has it yet. It may have run, and trying again could pay twice.
- SnakX shows the contract of both tokens before a swap, keeps the real XIAN at
  the top of the token list, and removes hidden characters from names. A token
  that a stranger sent you could look like XIAN.
- A balance that cannot be read shows as unknown, not as 0, and no longer says
  that you have too little.
- The token list works with the keyboard, a broken logo falls back to a letter,
  a tiny amount no longer shows as 0, and an unusable slippage is pointed out.
- The swap page loads its tokens after a node that did not answer is back.
- SnakX counts the protocol fee into a withdrawal. In a pool with much trading,
  withdrawals failed with the usual slippage setting.
- SnakX says when the node does not answer. The pools page loaded forever, a
  pool was "not found" and the portfolio looked empty.
- `scripts/bootstrap_dex.py` says why a deployment failed.
