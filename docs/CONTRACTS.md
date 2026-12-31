# Contract Behavior

What the DEX contracts guarantee and where they differ from what you may expect. The
[README](../README.md) shows how to deploy and call them;
[`dex-interface.json`](../dex-interface.json) lists every function.

## Pairs and Liquidity Tokens

- Every pair has a bound XSC-0001 LP token contract. The factory owner registers
  the canonical LP token with `registerLpToken(tokenA, tokenB, lpToken)` before
  the pair exists. `createPair(tokenA, tokenB)` and router auto-creation during
  `addLiquidity` use the registered token; an optional `lpToken` argument is
  accepted only when it matches that registration. The pair contract
  mints/burns that LP token directly; users transfer it with `transfer` and
  approve removals with `approve(amount, to="con_dex")`.
- `registerLpToken` accepts only an unchanged `con_lp_token`: the hash of its
  canonical source must match `LP_TOKEN_SOURCE_HASH` in `con_pairs`, its minter
  must be `con_pairs`, and it must be deployed without a contract owner. Any
  other LP token could let somebody take or lock what a new pair receives.
  Comments and layout of the source do not matter.
- The node's compiler writes the canonical source. If a later compiler version
  writes it differently, `registerLpToken` refuses every new LP token with
  `SNAKX: INVALID_LP_TOKEN`. Existing pairs keep working. The tests here fail
  with such a compiler, so notice it before you release a node with it. On a
  running network the new hash then has to go into `con_pairs` through a
  governance state patch. The lotteries in `xian-contracts` check their entropy
  contract in the same way.
- LP tokens and pair tokens are disjoint: a registered LP token cannot be a
  token of any pair, and a token that already trades in a pair cannot be
  registered as an LP token. `con_pairs` holds both pair reserves and LP tokens
  awaiting `burn`, so mixing the two would let `burn` pay out another pair's
  reserves.
- LP-token recipients and configured authorities use lowercase for 64-character
  hexadecimal account keys. The token rejects uppercase letters and surrounding
  whitespace in those keys. Named destinations such as `con_pairs` retain their exact spelling.

## Ownership

- One account owns the DEX. `con_pairs` stores it and `con_dex` reads it from
  there. It registers LP tokens, sets zero-fee signers, and receives the protocol
  fees. It can also correct a fee-on-transfer flag with
  `set_fee_on_transfer_token(...)`, for example when a token drops its fee.
- The owner is the deployer of `con_pairs` unless its constructor gets
  `owner_account`. A genesis block deploys contracts as `sys`, an account nobody
  can sign for, so it must pass one.
- The owner hands the DEX over with `change_owner(new_owner)`. It changes hands
  when the new owner calls `accept_ownership()`; until then
  `cancel_ownership_transfer()` stops it. Protocol fees that no pair has minted
  yet go to the new owner. If the owner's key is lost, nobody can start a handover
  or register an LP token, so no new pair can open. Existing pairs keep working.
- The owner can take nothing from a pair, neither an existing nor a new one.
  Whoever deploys an LP token still chooses its name and logo.

## Swap and Protocol Fees

- Zero-fee signer accounts can be enabled with
  `set_zero_fee_trader(...)` for market makers or other approved flow.
  Zero-fee routing is signer-based and only applies through the router;
  direct pair swaps remain on the standard 30 bps fee path.
- Protocol-fee toggles advance a global fee-accounting epoch. Each pair resets
  its `kLast` baseline lazily at the next liquidity event, so growth accumulated
  while fees were disabled is never charged retroactively after re-enabling.

## Multi-hop routes

Each hop forwards its output to the next pair. A pair cannot forward to itself,
so quotes and swaps reject consecutive uses of the same pair with
`SNAKX: INVALID_PATH`. Use a different pair for every hop. Quotes use the
initial reserves for each pair, so revisiting an earlier pair after other
hops can produce a quote that fails at execution. A route may return to its
starting token through distinct pairs.

## Fee-on-Transfer Tokens

- The router and helper check the payer's balance around every input
  transfer. If a token debits more than the agreed input, the transaction
  rolls back with `SNAKX: EXCESSIVE_INPUT`. This also applies to liquidity
  deposits and the helper's purchase limit.
- A swap or liquidity withdrawal that would debit the pool more than
  its quoted payout rolls back with `SNAKX: EXCESSIVE_DEBIT`. This protects
  the funds of the remaining liquidity providers.
- No registration is needed. Every swap calculates from what arrived. When less arrives
  than was sent, the router flags the token in `fee_on_transfer_tokens`, usually in the
  first deposit, so clients can quote after the fee. A flagged token cannot be the bridge
  of a multi-hop route.
- `addLiquidity` moves a fee-on-transfer token first and takes only as much of the other
  token as matches what arrived. A first deposit has no pool price to follow and uses both
  amounts. Two fee-on-transfer tokens are sent in full.
- Router liquidity paths return and enforce actual received amounts, which
  matters for fee-on-transfer tokens.
- The `...SupportingFeeOnTransferTokens` swaps do the same as the plain ones.
  The names stay for the clients that call them.

## Precision and Quotes

- Tokens that expose `get_metadata().precision` route through the DEX with
  precision-aware amount normalization, including integer-precision public
  balances such as `shielded-note-token`. Settlement amounts round down to the
  token grid. The router compares swaps and liquidity receipts with the signed
  minimums exactly as supplied and returns actual swap receipts.
- `getAmountIn(amountOut, reserveIn, reserveOut, feeBps, tokenIn, tokenOut)`
  is the exact inverse of the router's exact-input quote: it returns the
  smallest input on `tokenIn`'s precision grid whose quote, floored to
  `tokenOut`'s precision, reaches `amountOut`. Omitted tokens use the full
  30-digit decimal grid.

### Why the inverse checks the first reachable amount

The router rounds the product of fee-adjusted input and output reserve
down before dividing. Several successive inputs can therefore have the
same rounded numerator and growing denominators. An output that reached
the requested amount can fall below it again. A binary search would miss
some cheaper inputs.

In integer units of 10⁻³⁰, let `S = 10**30`, `a` be the input after the fee,
`x` and `y` the input and output reserves, and `t` the requested output rounded
up to the output token's precision. The trade reaches its target exactly when

```text
ceil(t * (x + a) / S) <= floor(y * a / S)
```

The inverse checks the first possible input on the token grid. If it falls
short, it finds the first point where the interval between those two bounds
contains an integer. It removes whole slopes and exchanges the axes when both
slopes are fractional, reducing the denominators at each exchange. At 30 bps,
28- and 29-decimal inputs have a repeating fee remainder, so the search checks
each offset in that cycle. The final candidate also has to pass the forward
quote with its usual decimal limits.

## The Helper Contract

- `con_dex_helper.py` requires an explicit absolute `deadline`; relative
  minute-based guards cannot provide pre-inclusion expiry because they are
  computed from on-chain `now` at execution time.
- Helper price bounds are signed, not derived on-chain:
  `buy(buy_token, sell_token, amount, max_input, deadline)` quotes and pulls
  the minimum input needed for at least `amount` from the pool, capped by
  `max_input`. It reverts if the actual pool output falls short. Output token
  fees can reduce what the recipient receives;
  `sell(sell_token, buy_token, amount, min_out, deadline)` reverts when the
  recipient receives less than `min_out`. A bound computed inside the
  transaction would follow a manipulated price and protect nothing.
- `sell` pulls and reports the input rounded down to the token's precision.
  For a whole-token market, selling 2.99 spends 2 and leaves 0.99 with
  the trader. The signed `min_out` still applies in full.
- The helper approves only the input credited to it for that call. If a
  transfer fee leaves a fraction the router cannot spend, the helper
  reverts the entire trade. Use the router directly to avoid the extra
  transfer and its fee.
- Helper quoting is fee-tier aware, so zero-fee market-maker signers do not
  overpay when using the helper path.
