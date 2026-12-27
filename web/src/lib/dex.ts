import {
  DEFAULT_MAX_HOPS,
  deadlineFromNow,
  minimumAmountOutV2,
  planXianDexV2ExactInSwap,
  planXianDexV2TokenApproval,
  selectBestXianDexV2ExactInRoute,
  fixedUnits,
  type XianDexV2ExactInQuote,
  type XianDexV2Pair,
  type XianDexV2SwapPlanRequest,
  type XianDatetime
} from "@xian-tech/dex";
import { getClient, getRpcEpoch } from "./xian";
import { sendCall, type SendCallResult } from "./wallet";
import {
  DEX_PAIRS,
  DEX_ROUTER,
  DEFAULT_FEE_BPS,
  SWAP_CHI_MARGIN,
  ZERO_FEE_BPS
} from "./constants";
import { fixed } from "@xian-tech/client";
import { chainAmount } from "./amounts";
import { getTokenInfo } from "./tokens";
import { toNumber } from "./format";

export interface PairInfo extends XianDexV2Pair {
  totalSupply: string;
  blockTimestampLast: string | null;
  creationTime: string | null;
}

export async function getPairCount(): Promise<number> {
  const client = getClient();
  const v = await client.getState(DEX_PAIRS, "pairs_num");
  return toNumber(v);
}

export async function getPairId(tokenA: string, tokenB: string, client = getClient()): Promise<number | null> {
  const [a, b] = tokenA < tokenB ? [tokenA, tokenB] : [tokenB, tokenA];
  const v = await client.getState(DEX_PAIRS, "toks_to_pair", [a, b]);
  if (v == null) return null;
  const n = toNumber(v);
  return n > 0 ? n : null;
}

export async function getPair(id: number, client = getClient()): Promise<PairInfo | null> {
  const snapshot = await client.contract(DEX_PAIRS).call("getPoolSnapshot", { pair: id });
  if (snapshot == null) return null;
  const { token0, token1, reserve0, reserve1, totalSupply, blockTimestampLast, creationTime } =
    snapshot as Record<string, unknown>;
  if (typeof token0 !== "string" || typeof token1 !== "string") {
    throw new Error(`Invalid snapshot for pool ${id}`);
  }
  const [info0, info1] = await Promise.all([getTokenInfo(token0), getTokenInfo(token1)]);
  return {
    id,
    precision0: info0.precision,
    precision1: info1.precision,
    token0,
    token1,
    reserve0: chainAmount(reserve0),
    reserve1: chainAmount(reserve1),
    totalSupply: chainAmount(totalSupply),
    blockTimestampLast: blockTimestampLast == null ? null : String(blockTimestampLast),
    creationTime: creationTime == null ? null : String(creationTime)
  };
}

export async function listAllPairs(): Promise<PairInfo[]> {
  return (await readPairIndex()).pairs;
}

interface PairIndex {
  pairs: PairInfo[];
  complete: boolean;
}

async function readPairIndex(): Promise<PairIndex> {
  const count = await getPairCount();
  const ids = Array.from({ length: count }, (_, i) => i + 1);
  const results = await Promise.all(ids.map((id) => getPair(id).catch(() => null)));
  const pairs = results.filter((p): p is PairInfo => p != null);
  return { pairs, complete: pairs.length === ids.length };
}

// Each pair binds its own LP token contract (con_lp_token template). LP holder
// balances and approvals live in that token contract, NOT in con_pairs — the
// pair only records the token's name under pairs[id, "lpToken"].
export async function getLpTokenName(pairId: number, client = getClient()): Promise<string | null> {
  const v = await client.getState(DEX_PAIRS, "pairs", [String(pairId), "lpToken"]);
  if (v == null || v === 0) return null;
  return String(v);
}

export async function getLpBalance(pairId: number, address: string): Promise<number> {
  return (await getLpBalanceSnapshot(pairId, address)).value;
}

export interface LpBalanceSnapshot {
  lpToken: string | null;
  value: number;
  input: string;
}

export async function getLpBalanceSnapshot(
  pairId: number,
  address: string
): Promise<LpBalanceSnapshot> {
  const lpToken = await getLpTokenName(pairId);
  if (!lpToken) return { lpToken: null, value: 0, input: "0" };
  const v = await getClient().getState(lpToken, "balances", [address]);
  const input = chainAmount(v);
  return {
    lpToken,
    value: Number(input),
    input
  };
}

export async function getTradeFeeBps(account: string, client = getClient()): Promise<number> {
  try {
    const v = await client.call({
      sender: account,
      contract: DEX_ROUTER,
      function: "getTradeFeeBps",
      kwargs: { account }
    });
    const n = toNumber(v);
    return n === ZERO_FEE_BPS ? ZERO_FEE_BPS : DEFAULT_FEE_BPS;
  } catch {
    return DEFAULT_FEE_BPS;
  }
}

/** Those of the tokens that the router marked as taking a fee on transfers. */
export async function feeTokensOf(tokens: string[], client = getClient()): Promise<string[]> {
  const flags = await Promise.all(
    tokens.map((token) => client.getState(DEX_ROUTER, "fee_on_transfer_tokens", [token]))
  );
  return tokens.filter((_, index) => flags[index] === true);
}

// ── Quoting ────────────────────────────────────────────────────

export type QuoteResult = XianDexV2ExactInQuote;

export async function findDirectRoute(
  fromToken: string,
  toToken: string
): Promise<{ pairId: number; pair: PairInfo } | null> {
  const id = await getPairId(fromToken, toToken);
  if (!id) return null;
  const pair = await getPair(id);
  return pair ? { pairId: id, pair } : null;
}

// ── Pair index (for multi-hop routing) ─────────────────────────

interface RoutingIndex extends PairIndex {
  /** Those of the pools' tokens that take a fee on transfers. */
  feeTokens: string[];
}

let pairCache: { ts: number; epoch: number; index: Promise<RoutingIndex> } | null = null;
const PAIR_CACHE_MS = 30_000;

async function readRoutingIndex(): Promise<RoutingIndex> {
  const index = await readPairIndex();
  const tokens = new Set(index.pairs.flatMap((pair) => [pair.token0, pair.token1]));
  return { ...index, feeTokens: await feeTokensOf([...tokens]) };
}

async function getRoutingIndex(): Promise<RoutingIndex> {
  const now = Date.now();
  const epoch = getRpcEpoch();
  if (pairCache?.epoch === epoch && now - pairCache.ts < PAIR_CACHE_MS) return pairCache.index;
  const request = { ts: now, epoch, index: readRoutingIndex() };
  pairCache = request;
  try {
    const index = await request.index;
    if (!index.complete && pairCache === request) pairCache = null;
    return index;
  } catch (error) {
    if (pairCache === request) pairCache = null;
    throw error;
  }
}

export function invalidatePairCache(): void {
  pairCache = null;
}

export async function quoteSwap(
  fromToken: string,
  toToken: string,
  amountIn: string,
  feeBps: number
): Promise<QuoteResult | null> {
  if (fixedUnits(amountIn) <= 0n) return null;
  const { pairs, feeTokens } = await getRoutingIndex();
  return selectBestXianDexV2ExactInRoute({
    pairs,
    feeOnTransferTokens: feeTokens,
    fromToken,
    toToken,
    amountIn,
    feeBps,
    maxHops: DEFAULT_MAX_HOPS
  });
}

const ANY_OUTPUT_BPS = 10_000;
const SIMULATION_MINUTES = 20;

export interface PricedQuote {
  quote: QuoteResult;
  /** The tokens on the route that take a fee on transfers. */
  feeTokens: string[];
  /** Whether the output is what arrives after those fees. */
  exact: boolean;
  /** Why the node could not calculate the output after fees. */
  problem: string | null;
}

/**
 * The quote with the output that arrives after transfer fees. Every token sets
 * its own rules, so the node simulates the swap. That needs the approval and
 * the balance of the account; without them the output is the one before fees.
 */
export async function includeTransferFees(
  quote: QuoteResult, account: string | null, client = getClient()
): Promise<PricedQuote> {
  const feeTokens = await feeTokensOf([quote.hops[0]!.fromToken, ...quote.hops.map((hop) => hop.toToken)], client);
  if (!feeTokens.length || !account) return { quote, feeTokens, exact: !feeTokens.length, problem: null };
  try {
    const { call } = planXianDexV2ExactInSwap({
      quote, recipient: account, slippageBps: ANY_OUTPUT_BPS, deadline: deadlineFromNow(SIMULATION_MINUTES),
      routerContract: DEX_ROUTER, feeOnTransferTokens: feeTokens
    });
    const received = await client.call({ sender: account, ...call });
    return { quote: { ...quote, amountOut: chainAmount(received) }, feeTokens, exact: true, problem: null };
  } catch (error) {
    return { quote, feeTokens, exact: false, problem: error instanceof Error ? error.message : String(error) };
  }
}

export async function refreshSwapQuote(
  quote: QuoteResult, client: ReturnType<typeof getClient>, feeBps: number, account: string
): Promise<PricedQuote | null> {
  const pools = await Promise.all(quote.path.map((id) => getPair(id, client)));
  if (pools.some((pool) => pool === null)) return null;
  const refreshed = selectBestXianDexV2ExactInRoute({
    pairs: pools.filter((pool): pool is PairInfo => pool !== null),
    fromToken: quote.hops[0]!.fromToken,
    toToken: quote.hops.at(-1)!.toToken,
    amountIn: quote.amountIn,
    feeBps,
    maxHops: quote.path.length
  });
  return refreshed && includeTransferFees(refreshed, account, client);
}

// ── Tx helpers ─────────────────────────────────────────────────

export { deadlineFromNow };
export type { XianDatetime };

export async function approveToken(
  token: string,
  spender: string,
  amount: string,
  sender: DexSender
): Promise<SendCallResult> {
  return sendCall({ ...planXianDexV2TokenApproval({ token, spender, amount }), ...sender });
}

/** The chi a call uses in simulation, or null when it fails or cannot be simulated. */
export async function estimateChiFor(
  sender: string,
  contract: string,
  fn: string,
  kwargs: Record<string, unknown>
): Promise<number | null> {
  try {
    const result = await getClient().estimateChi({
      sender,
      contract,
      function: fn,
      kwargs
    });
    return result.simulation.status ? null : result.estimated;
  } catch {
    return null;
  }
}

export async function swap(args: XianDexV2SwapPlanRequest, sender: DexSender): Promise<SendCallResult> {
  const { call } = planXianDexV2ExactInSwap({ ...args, routerContract: DEX_ROUTER });
  const estimated = await estimateChiFor(sender.expectedSender, call.contract, call.function, call.kwargs);
  // Without an estimate the wallet simulates the call itself and refuses one that fails.
  const budget = estimated === null ? {} : { chiSupplied: estimated + SWAP_CHI_MARGIN };
  return sendCall({ ...call, ...sender, ...budget });
}

type DexSender = { chainId: string; expectedSender: string };

export interface AddLiquidityArgs {
  tokenA: string;
  tokenB: string;
  amountADesired: string;
  amountBDesired: string;
  amountAMin: string;
  amountBMin: string;
  to: string;
  deadline: XianDatetime;
}

export function addLiquidityCall(args: AddLiquidityArgs) {
  return {
    contract: DEX_ROUTER,
    function: "addLiquidity",
    kwargs: {
      tokenA: args.tokenA,
      tokenB: args.tokenB,
      amountADesired: fixed(args.amountADesired),
      amountBDesired: fixed(args.amountBDesired),
      amountAMin: fixed(args.amountAMin),
      amountBMin: fixed(args.amountBMin),
      to: args.to,
      deadline: args.deadline
    }
  };
}

export function addLiquidity(args: AddLiquidityArgs, sender: DexSender): Promise<SendCallResult> {
  return sendCall({ ...sender, ...addLiquidityCall(args) });
}

export interface RemoveLiquidityArgs {
  tokenA: string;
  tokenB: string;
  liquidity: string;
  amountAMin: string;
  amountBMin: string;
  to: string;
  deadline: XianDatetime;
}

export function removeLiquidityCall(args: RemoveLiquidityArgs) {
  return {
    contract: DEX_ROUTER,
    function: "removeLiquidity",
    kwargs: {
      tokenA: args.tokenA,
      tokenB: args.tokenB,
      liquidity: fixed(args.liquidity),
      amountAMin: fixed(args.amountAMin),
      amountBMin: fixed(args.amountBMin),
      to: args.to,
      deadline: args.deadline
    }
  };
}

export function removeLiquidity(args: RemoveLiquidityArgs, sender: DexSender): Promise<SendCallResult> {
  return sendCall({ ...sender, ...removeLiquidityCall(args) });
}

/**
 * The plan of a deposit or withdrawal. When one of its tokens takes a fee on
 * transfers, its minimums follow the amounts that the node simulates.
 */
export async function minimumsAfterFees<Plan extends AddLiquidityArgs | RemoveLiquidityArgs>(
  plan: Plan,
  toCall: (plan: Plan) => ReturnType<typeof addLiquidityCall | typeof removeLiquidityCall>,
  terms: { slippageBps: number; precisionA: number | null; precisionB: number | null },
  client = getClient()
): Promise<Plan> {
  if (!(await feeTokensOf([plan.tokenA, plan.tokenB], client)).length) return plan;
  const anyAmount = toCall({ ...plan, amountAMin: "0", amountBMin: "0" });
  const [amountA, amountB] = await client.call({ sender: plan.to, ...anyAmount }) as unknown[];
  return {
    ...plan,
    amountAMin: minimumAmountOutV2(chainAmount(amountA), terms.slippageBps, terms.precisionA ?? 30),
    amountBMin: minimumAmountOutV2(chainAmount(amountB), terms.slippageBps, terms.precisionB ?? 30)
  };
}
