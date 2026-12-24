# xian-dex

`xian-dex` owns the Xian DEX product surface: the canonical AMM contracts,
the SnakX web frontend, and the hash-pinned bundle manifest that downstream
consumers (CLI bootstrap flows, localnet harnesses, dapps) deploy and
verify against.

This repo holds *the DEX* — both contracts and frontend — as a single
tightly-coupled system. Operator automation that watches DEX events and
acts on them lives in [`xian-dex-automation`](../xian-dex-automation), not
here.

## Product Shape

```mermaid
flowchart LR
  Source["Contract sources"] --> Bundle["contract-bundle.json"]
  Source --> Interface["dex-interface.json"]
  Bundle --> Bootstrap["scripts/bootstrap_dex.py"]
  Bundle --> CLI["xian-cli bundle validation"]
  Interface --> Agents["Agent planners and tool adapters"]
  Bootstrap --> Chain["Running Xian network"]
  Stack["xian-stack localnet harness"] --> Bootstrap
  Web["SnakX web frontend"] -->|reads through SDK| Chain
  Web -->|writes through wallet provider| Wallet["Browser wallet"]
  Wallet --> Chain
  Chain --> Events["DEX events"]
  Events --> Automation["xian-dex-automation"]
```

## Status

`candidate`. Contracts are usable and covered by package-local tests, with
deeper hardening required before they are treated as a polished production
drop-in.

## Quick Start

Contracts and tests:

```bash
uv sync --group dev
uv run python scripts/validate_contracts.py
uv run pytest
```

The Python workspace expects sibling `xian-contracting` and `xian-linter`
checkouts, matching the rest of the Xian repo set.

Frontend:

```bash
cd web
npm install
npm run dev      # local dev server
npm run build    # production build
```

## Deployment and Integration

There are three supported ways to consume the DEX, depending on what you are
building:

| Consumer | Use this | Why |
| --- | --- | --- |
| Localnet / release harness | `scripts/bootstrap_dex.py` delegating to the stack backend | exercises the same local deployment path while keeping the product entrypoint in this repo |
| Operators / app starters | `scripts/bootstrap_dex.py` from this repo | installs the packaged DEX contracts onto a running network without putting product logic in `xian-cli` |
| Dapps / custom tooling | `contract-bundle.json` and the canonical contract names | verifies source hashes and knows deployment order / roles |
| AI agents / tool adapters | `dex-interface.json` plus `contract-bundle.json` | discovers typed reads and writes, event and error schemas, examples, and transaction safety policies without scraping source |

Validate the bundle from this repo:

```bash
uv run python scripts/validate_contracts.py
uv run --project ../xian-cli xian contract bundle validate contract-bundle.json
```

### Machine-readable agent interface

[`dex-interface.json`](dex-interface.json) is the first-class contract interface
for agents and other generated clients. It identifies the canonical bundle,
mirrors each bundled contract, and describes every exported function's argument
names, source types, defaults, read/write interaction, return shape, and safety
policies. It also publishes contract event fields, stable assertion messages,
and complete multi-step examples for discovery, quoting, swaps, and liquidity.

Load it directly as JSON and choose `read` functions for unsigned contract calls
and `write` functions for simulation followed by wallet signing. Resolve every
function-level `safety` id through the top-level `safety.policies` map before
constructing a transaction. Example discovery with `jq`:

```bash
jq '.contracts[] | {
  contract: .name,
  reads: [.functions[] | select(.interaction == "read") | .name],
  writes: [.functions[] | select(.interaction == "write") | .name]
}' dex-interface.json

jq '.examples[] | select(.name == "swap_exact_input")' dex-interface.json
```

The normal contract validator rejects drift in interface contract membership,
bundle metadata and hashes, exported names/signatures/defaults, event field
schemas, and stable assertion messages:

```bash
uv run python scripts/validate_contracts.py
```

Bootstrap DEX contracts on a disposable standard Malachite localnet. The
stack reads the RPC port from its network manifest and uses the local founder
key. Set `XIAN_MALACHITE_LOCALNET_HOME` for a custom network directory.

```bash
cd ../xian-stack
make localnet-build
make localnet-init
make localnet-up
cd ../xian-dex
uv run python scripts/bootstrap_dex.py --recipe core
```

For operator automation, validate the repo-owned bundle with `xian-cli` and
run the repo bootstrap script after the node is healthy:

```bash
uv run --project ../xian-cli xian contract bundle validate contract-bundle.json
XIAN_NODE_URL=http://127.0.0.1:26657 \
XIAN_WALLET_PRIVATE_KEY="$XIAN_PRIVATE_KEY" \
  uv run python scripts/bootstrap_dex.py --recipe local-demo
```

The bootstrap supplies xian-py's simulated chi plus the SDK margin. The bundle's
chi ceilings are manifest information; supplying a larger fixed budget would
charge half of the unused chi. Supply the deployer key through
`XIAN_DEX_DEPLOYER_PRIVATE_KEY`, `XIAN_WALLET_PRIVATE_KEY`, or
`--deployer-key-file`.

Read DEX state from Python:

```python
from xian_py import Xian

with Xian("http://127.0.0.1:26657") as client:
    pair = client.contract("con_pairs").call(
        "pairFor",
        tokenA="currency",
        tokenB="con_dex_demo_token",
    )
    reserves = client.contract("con_pairs").call("getReserves", pair=pair)
    quote = client.contract("con_dex").call(
        "getAmountsOut",
        amountIn=10,
        src="currency",
        path=[pair],
    )
    print(pair, reserves, quote)
```

Read DEX state from TypeScript:

```ts
import { XianClient } from "@xian-tech/client";

const client = new XianClient({ rpcUrl: "http://127.0.0.1:26657" });
const pair = await client.contract("con_pairs").call("pairFor", {
  tokenA: "currency",
  tokenB: "con_dex_demo_token",
});
const quote = await client.contract("con_dex").call("getAmountsOut", {
  amountIn: 10,
  src: "currency",
  path: [pair],
});

console.log(pair, quote);
```

The frontend uses the configured node RPC and lets users change the RPC from the
Settings modal. For local testing, point it at the same local node used for
bootstrap and make sure the browser wallet is connected to that chain before
sending transactions.

## Principles

- **One coupled system.** Contracts and frontend ship together; review and
  validate them as one product.
- **Router-driven liquidity.** Pair balance crediting is router-driven;
  unsolicited token transfers into `con_pairs` are not automatically
  attributed to any pair.
- **Bundle and interface are canonical artifacts.** Downstream consumers deploy
  from `contract-bundle.json` (hash-pinned source, contract roles, deployment
  order, default chi budgets) and plan calls from `dex-interface.json`, not from
  ad-hoc parsing of raw `src/` files.
- **No off-chain automation here.** Event-driven actions, schedulers, and
  fillers belong in `xian-dex-automation`.
- **Fee-on-transfer tokens need no registration.** Every swap calculates from
  what arrived. When less arrives than was sent, the router flags the token in
  `fee_on_transfer_tokens`, usually in the first deposit, so clients can quote
  after the fee. A flagged token cannot be the bridge of a multi-hop route.
- **Deposits follow the fee token.** `addLiquidity` moves a fee-on-transfer
  token first and takes only as much of the other token as matches what
  arrived. A first deposit has no pool price to follow and uses both amounts.
  Two fee-on-transfer tokens are sent in full.

## Key Directories

- `src/` — contract sources:
  - `con_pairs.py` — pair factory, reserve bookkeeping, and LP mint/burn routing
    (account balances belong to the pair-bound LP token).
  - `con_dex.py` — router-style liquidity and swap entrypoints.
  - `con_dex_helper.py` — convenience helper around the router for
    single-pair buy/sell flows.
  - `con_lp_token.py` — XSC001-compatible LP token template for pairs that
    mint transferable LP tokens.
- `contract-bundle.json` — machine-readable bundle manifest with source
  hashes, contract roles, deployment order, and default chi budgets.
- `dex-interface.json` — agent-oriented typed contract functions, events,
  errors, examples, and safety policies; validated against sources and bundle.
- `tests/` — package-local router and pair integration tests, including
  protocol-fee minting, multi-hop routing, and LP token allowance flows.
- `scripts/` — `bootstrap_dex.py` product-owned installer wrapper and
  `validate_contracts.py` lint, compile, and bundle-hash checker.
- `web/` — SnakX frontend (Vite + React + TypeScript). Talks to the
  canonical contract names (`con_pairs`, `con_dex`, `con_dex_helper`)
  through `@xian-tech/client` for reads and the connected wallet (extension
  or WalletConnect) for writes. See [web/README.md](web/README.md) for route-level
  and wallet integration details.

## Contract Behavior Notes

- Router liquidity paths return and enforce actual received amounts, which
  matters for fee-on-transfer tokens.
- Every pair has a bound XSC001 LP token contract. The factory owner registers
  the canonical LP token with `registerLpToken(tokenA, tokenB, lpToken)` before
  the pair exists. `createPair(tokenA, tokenB)` and router auto-creation during
  `addLiquidity` use the registered token; an optional `lpToken` argument is
  accepted only when it matches that registration. The pair contract
  mints/burns that LP token directly; users transfer it with `transfer` and
  approve removals with `approve(amount, to="con_dex")`.
- LP tokens and pair tokens are disjoint: a registered LP token cannot be a
  token of any pair, and a token that already trades in a pair cannot be
  registered as an LP token. `con_pairs` holds both pair reserves and LP tokens
  awaiting `burn`, so mixing the two would let `burn` pay out another pair's
  reserves.
- LP-token recipients and configured authorities use lowercase for 64-character
  hexadecimal account keys. The token rejects uppercase letters and surrounding
  whitespace in those keys. Named destinations such as `con_pairs` retain their exact spelling.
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
  yet go to the new owner. If the owner's key is lost, nobody can start a handover.
- Zero-fee signer accounts can be enabled with
  `set_zero_fee_trader(...)` for market makers or other approved flow.
  Zero-fee routing is signer-based and only applies through the router;
  direct pair swaps remain on the standard 30 bps fee path.
- Protocol-fee toggles advance a global fee-accounting epoch. Each pair resets
  its `kLast` baseline lazily at the next liquidity event, so growth accumulated
  while fees were disabled is never charged retroactively after re-enabling.
- The `...SupportingFeeOnTransferTokens` swaps do the same as the plain ones.
  The names stay for the clients that call them.
- Tokens that expose `get_metadata().precision` route through the DEX with
  precision-aware amount normalization, including integer-precision public
  balances such as `shielded-note-token`. Settlement amounts round down to the
  token grid. The router compares swaps and liquidity receipts with the signed
  minimums exactly as supplied and returns actual swap receipts.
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
- The helper approves only the input credited to it for that call. When the
  input token charges fees on both transfer legs, use the router directly to
  avoid the extra transfer or use helper `sell` with a recipient minimum.
- `getAmountIn(amountOut, reserveIn, reserveOut, feeBps, tokenIn, tokenOut)`
  is the exact inverse of the router's exact-input quote: it returns the
  smallest input on `tokenIn`'s precision grid whose quote, floored to
  `tokenOut`'s precision, reaches `amountOut`. Omitted tokens use the full
  30-digit decimal grid.
- Helper quoting is fee-tier aware, so zero-fee market-maker signers do not
  overpay when using the helper path.

## Validation

```bash
uv sync --group dev
uv run python scripts/validate_contracts.py     # lint, compile, bundle + interface drift
uv run pytest                                   # contract tests
( cd web && npm install && npm run build )      # frontend TS build
```

Some optional integration assertions use contracts that live in the sibling
`xian-contracts` checkout. Set `XIAN_CONTRACTS_ROOT` when that checkout is
not at `../xian-contracts/contracts`.

## Related Docs

- [web/README.md](web/README.md) — SnakX frontend routes and wallet integration
- [contract-bundle.json](contract-bundle.json) — canonical hash-pinned bundle for downstream deployers
- [dex-interface.json](dex-interface.json) — canonical machine-readable DEX calls, events, errors, examples, and safety metadata
- [../xian-dex-automation/README.md](../xian-dex-automation/README.md) — deterministic event-driven DEX automation
