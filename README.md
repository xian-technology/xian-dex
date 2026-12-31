# xian-dex

[![CI](https://github.com/xian-technology/xian-dex/actions/workflows/ci.yml/badge.svg)](https://github.com/xian-technology/xian-dex/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

`xian-dex` is the decentralized exchange of Xian: the automated market maker contracts,
the SnakX web app for traders and liquidity providers, and two machine-readable files
that tools and AI agents use to deploy and call it.

Traders find the [DEX guide](https://docs.xian.technology/products/dex) on the docs
site. This README is for people who build on the DEX or work on it. Automatic trading on
DEX events lives in
[`xian-dex-automation`](https://github.com/xian-technology/xian-dex-automation).

## Overview

```mermaid
flowchart LR
  Source["Contract sources"] --> Bundle["contract-bundle.json"]
  Source --> Interface["dex-interface.json"]
  Bundle --> Bootstrap["scripts/bootstrap_dex.py"]
  Bundle --> Genesis["xian-configs genesis bundles"]
  Interface --> Agents["Agents and tool adapters"]
  Bootstrap --> Chain["Running Xian network"]
  Genesis --> Chain
  Web["SnakX web app"] -->|reads through the SDK| Chain
  Web -->|writes through the wallet| Wallet["Xian wallet"]
  Wallet --> Chain
  Chain --> Events["DEX events"]
  Events --> Automation["xian-dex-automation"]
```

| Contract | Role |
| --- | --- |
| `con_pairs` | creates pairs, stores their reserves, and mints and burns liquidity tokens |
| `con_dex` | the router: add and remove liquidity, swap along one or more pairs |
| `con_dex_helper` | shortcut for buying or selling on a single pair |
| `con_lp_token` | template for liquidity tokens; each pair has its own copy, which holds the balances and approvals |

A standard swap costs 0.3% (30 bps). [docs/CONTRACTS.md](docs/CONTRACTS.md) explains
fees, ownership, precision, and tokens that charge a fee on transfers.

## Status

`candidate`. The contracts are usable and covered by tests in this repo. They need
deeper hardening before anyone treats them as ready for production.

## Quick Start

You need Python 3.14, [`uv`](https://docs.astral.sh/uv/), and sibling checkouts of
[`xian-contracting`](https://github.com/xian-technology/xian-contracting) and
[`xian-linter`](https://github.com/xian-technology/xian-linter). The web app also needs
Node.js and a built checkout of [`xian-js`](https://github.com/xian-technology/xian-js).

Check and test the contracts:

```bash
uv sync --group dev
uv run python scripts/validate_contracts.py
uv run pytest
```

Run SnakX:

```bash
cd web
npm install
npm run dev      # http://localhost:5173
```

SnakX reads from `http://127.0.0.1:26657` until you change the RPC in its settings. Set
the wallet to the same chain before you send a transaction. [web/README.md](web/README.md)
covers its pages, wallet connection and build settings.

## Deploying the DEX

The genesis bundles in
[`xian-configs`](https://github.com/xian-technology/xian-configs) already contain the DEX
contracts, so check a network for `con_dex` before you deploy.

| You are | Use | What you get |
| --- | --- | --- |
| running a localnet or a release test | `scripts/bootstrap_dex.py` | the same local deployment path the stack tests |
| operating a network or an app starter | `scripts/bootstrap_dex.py` | the packaged contracts on a running network |
| writing a dapp or tool | `contract-bundle.json` | source hashes, roles and deployment order |
| writing an AI agent or adapter | `dex-interface.json` and the bundle | typed calls, events, errors and safety rules without reading source |

Validate the bundle first:

```bash
uv run python scripts/validate_contracts.py
uv run --project ../xian-cli xian contract bundle validate contract-bundle.json
```

### On a localnet

The script finds the RPC port in the localnet's manifest and signs with the local founder
key. Set `XIAN_MALACHITE_LOCALNET_HOME` for a custom network directory.

```bash
cd ../xian-stack
make localnet-build
make localnet-init
make localnet-up
cd ../xian-dex
uv run python scripts/bootstrap_dex.py --recipe core
```

### On another node

```bash
XIAN_NODE_URL=http://127.0.0.1:26657 \
XIAN_WALLET_PRIVATE_KEY="$XIAN_PRIVATE_KEY" \
  uv run python scripts/bootstrap_dex.py --recipe local-demo
```

Pass the deployer key in `XIAN_DEX_DEPLOYER_PRIVATE_KEY`, `XIAN_WALLET_PRIVATE_KEY` or
`--deployer-key-file`.

The script pays the chi that a simulation measured plus the SDK margin. The chi ceilings
in the bundle are information only: a larger fixed budget would cost half of the chi that
stays unused.

## Reading DEX State

Python, with [`xian-py`](https://github.com/xian-technology/xian-py):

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

TypeScript, with [`@xian-tech/client`](https://github.com/xian-technology/xian-js):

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

`@xian-tech/dex` adds route search, price impact and swap planning on top.

## Interface for Agents and Tools

[`dex-interface.json`](dex-interface.json) describes every exported function: argument
names, source types, defaults, whether it reads or writes, what it returns, and which
safety policies apply. It also lists event fields, stable error messages, and complete
examples for discovery, quotes, swaps and liquidity.

- Call `read` functions unsigned. Simulate `write` functions, then sign them with a wallet.
- Look up every `safety` ID of a function in `safety.policies` before you build a
  transaction.

```bash
jq '.contracts[] | {
  contract: .name,
  reads: [.functions[] | select(.interaction == "read") | .name],
  writes: [.functions[] | select(.interaction == "write") | .name]
}' dex-interface.json

jq '.examples[] | select(.name == "swap_exact_input")' dex-interface.json
```

`scripts/validate_contracts.py` fails when the interface no longer matches the bundle or
the sources: contract membership, metadata and hashes, exported names, signatures and
defaults, event fields, and error messages.

## Principles

- **One coupled system.** Contracts and web app ship together. Review and validate them as
  one product.
- **Swap routes.** Choose a different pair for each hop. The router rejects
  consecutive uses of one pair. Reusing an earlier pair later in the route
  can also invalidate the quote because the first swap changes its reserves.
- **Router-driven liquidity.** Only the router credits a pair. Tokens sent straight to
  `con_pairs` belong to no pair.
- **Accounts.** Supply a nonblank swap or liquidity recipient, LP account and
  exchange owner. The contracts do not trim account names before using them.
- **The bundle and the interface are the source for consumers.** Deploy from
  `contract-bundle.json` and plan calls from `dex-interface.json`, not by parsing `src/`.
- **No automation here.** Event-driven actions, schedulers and fillers belong in
  `xian-dex-automation`.
- **Fee-on-transfer tokens need no registration.** Swaps calculate from what arrived, and
  deposits follow the token that charges the fee. See
  [docs/CONTRACTS.md](docs/CONTRACTS.md#fee-on-transfer-tokens).

## Key Directories

- `src/` — the four contract sources
- `contract-bundle.json` — source hashes, contract roles, deployment order and default chi
  budgets
- `dex-interface.json` — typed functions, events, errors, examples and safety policies
- `scripts/` — `bootstrap_dex.py` (deploy) and `validate_contracts.py` (lint, compile,
  bundle and interface check)
- `tests/` — router and pair tests, including protocol fees, multi-hop routes and
  liquidity-token allowances
- `web/` — SnakX, built with Vite, React and TypeScript
- `docs/` — contract behavior in detail

## Validation

```bash
uv sync --group dev
uv run python scripts/validate_contracts.py     # lint, compile, bundle and interface
uv run pytest                                   # contract tests
( cd web && npm install && npm run lint && npm test && npm run build )
```

Some optional integration tests use contracts from
[`xian-contracts`](https://github.com/xian-technology/xian-contracts). Set
`XIAN_CONTRACTS_ROOT` when that checkout is not at `../xian-contracts/contracts`.

## Related Docs

- [AGENTS.md](AGENTS.md) — guidance for AI agents and contributors
- [docs/CONTRACTS.md](docs/CONTRACTS.md) — fees, ownership, precision and helper behavior
- [web/README.md](web/README.md) — SnakX pages, wallet connection and build settings
- [tests/README.md](tests/README.md) — what the tests cover
- [DEX on the docs site](https://docs.xian.technology/products/dex) — guide for users and integrators
- [`xian-dex-automation`](https://github.com/xian-technology/xian-dex-automation) — rule-driven trading on DEX events

## License

MIT, see [LICENSE](LICENSE).
