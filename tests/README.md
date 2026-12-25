# Tests

## Purpose

Tests of the DEX contracts and of the script that deploys them. They run the
contracts in the native VM.

## Contents

- `test_dex.py` — pairs, router, LP tokens and fees
- `test_dex_helper.py`, `test_amount_in.py` — one-call trades and exact quotes
- `test_lp_canonical_accounts.py`, `test_owner.py` — account spelling and owner rights
- `test_interface_manifest.py` — exported functions against the published interface
- `test_bootstrap_dex.py` — the deployment script

## Coverage

- pair creation and reserve setup
- liquidity add/remove against a fee-on-transfer token
- deposits with a fee-on-transfer token on either side of the pair, which keep
  their value instead of giving part of it to the other providers
- caller-order amount returns
- minimum amount checks on actual received amounts
- exact signed minimums across integer-precision liquidity, single-pair swaps,
  and multi-hop swaps, with atomic rollback on shortfalls
- single-path fee-on-transfer swap return values and rejection of a source
  token outside the pair
- unsolicited token transfers not being credited to a pair
- router-only pair crediting
- multi-hop routing and invalid-path rejection
- XSC001-compatible LP token minting, transfer, approval, and removal
- protocol fee (`feeTo`) minting on growth
- guarded multi-hop fee-on-transfer routing
- fee-on-transfer tokens recognised in the first deposit, or in a trade when
  the fee starts later, and tradable over every route
- fee-on-transfer token flag permissions and toggling
- zero-fee trader permissions, toggling, and better quote/execution outcomes
- helper absolute-deadline enforcement and signer-supplied price bounds
- helper receipt accounting for taxed inputs, and rollback of buys that do not
  meet the requested gross pool output
- `getAmountIn` as the exact, minimal inverse of the router quote across
  random reserves, fee tiers and token precisions
- helper quote behavior for zero-fee trader accounts
- machine-readable interface drift against the bundle and exported contract API

```mermaid
flowchart LR
  Fixtures["Contract fixtures"] --> PairTests["Pair and reserve tests"]
  Fixtures --> RouterTests["Router swap and liquidity tests"]
  Fixtures --> LPTests["LP token tests"]
  Fixtures --> FeeTests["Fee-on-transfer and zero-fee tests"]
  PairTests --> Pytest["pytest"]
  RouterTests --> Pytest
  LPTests --> Pytest
  FeeTests --> Pytest
```

## Next

Still worth adding:

- deeper economic simulations around feeTo and fee-tier configuration
- more scenario coverage around large route sequences and slippage bounds
