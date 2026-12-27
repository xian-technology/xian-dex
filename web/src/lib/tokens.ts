import { displayName } from "@xian-tech/web-kit";

import { getClient } from "./xian";
import { chainAmount } from "./amounts";
import { STORAGE_KEYS } from "./constants";
import { isValidContractName } from "./format";
import { registryContracts, registryOverride } from "./tokenRegistry";

export interface TokenInfo {
  contract: string;
  name: string;
  symbol: string;
  logo: string | null;
  precision: number | null;
}

const memoryCache = new Map<string, Promise<TokenInfo>>();
const RECENT_LIMIT = 8;

function readArray(key: string): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function writeArray(key: string, list: string[]): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(key, JSON.stringify(list));
}

function readCustom(): string[] {
  return readArray(STORAGE_KEYS.customTokens);
}

function writeCustom(list: string[]): void {
  writeArray(STORAGE_KEYS.customTokens, list);
}

function readRecent(): string[] {
  return readArray(STORAGE_KEYS.recentTokens);
}

function writeRecent(list: string[]): void {
  writeArray(STORAGE_KEYS.recentTokens, list);
}

/**
 * Return a deduped list of token contracts the picker should know about,
 * with recents first, then registry, then custom imports.
 */
export function listKnownContracts(): string[] {
  const recent = readRecent();
  const registry = registryContracts();
  const custom = readCustom();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of [...recent, ...registry, ...custom]) {
    if (seen.has(c)) continue;
    seen.add(c);
    out.push(c);
  }
  return out;
}

/**
 * Order the picker: curated tokens, then those the account holds. Anybody can send a
 * huge balance of a token called XIAN, so a balance never puts a token above them.
 */
export function sortForPicker<Row extends { info: { contract: string }; balance: number | null }>(rows: Row[]): Row[] {
  const curated = new Set(registryContracts());
  const rank = (row: Row) => (curated.has(row.info.contract) ? 0 : 1);
  const held = (row: Row) => row.balance ?? 0;
  return [...rows].sort((a, b) =>
    rank(a) - rank(b) || Number(held(b) > 0) - Number(held(a) > 0) || held(b) - held(a)
  );
}

/** Save a token contract as imported (persists across sessions). */
export function rememberToken(contract: string): void {
  if (!isValidContractName(contract)) return;
  if (registryContracts().includes(contract)) return;
  const custom = readCustom();
  if (custom.includes(contract)) return;
  custom.push(contract);
  writeCustom(custom);
}

/** Mark a token as recently used so the picker prioritises it. */
export function markRecent(contract: string): void {
  if (!isValidContractName(contract)) return;
  const recent = readRecent().filter((c) => c !== contract);
  recent.unshift(contract);
  writeRecent(recent.slice(0, RECENT_LIMIT));
}

export function forgetToken(contract: string): void {
  writeCustom(readCustom().filter((c) => c !== contract));
  writeRecent(readRecent().filter((c) => c !== contract));
  memoryCache.delete(contract);
}

export async function getTokenInfo(contract: string): Promise<TokenInfo> {
  const cached = memoryCache.get(contract);
  if (cached) return cached;
  const pending = readTokenInfo(contract);
  memoryCache.set(contract, pending);
  try {
    return await pending;
  } catch (error) {
    if (memoryCache.get(contract) === pending) memoryCache.delete(contract);
    throw error;
  }
}

/** The logo as far as it is on the chain. One elsewhere would tell its owner who looks at the token. */
function onChainLogo({ logoSvg, logoUrl }: { logoSvg?: string | null; logoUrl?: string | null }): string | null {
  if (logoSvg) return `data:image/svg+xml;utf8,${encodeURIComponent(logoSvg)}`;
  return logoUrl && /^data:image\//i.test(logoUrl) ? logoUrl : null;
}

/** How the site shows a token: its curated entry first, then what the token says about itself. */
export function tokenIdentity(
  contract: string, meta: Partial<Record<"name" | "symbol" | "logoSvg" | "logoUrl", string | null>> | null
): Pick<TokenInfo, "contract" | "name" | "symbol" | "logo"> {
  const override = registryOverride(contract);
  return {
    contract,
    name: displayName(override?.name ?? meta?.name ?? "") || contract,
    symbol:
      displayName(override?.symbol ?? meta?.symbol ?? "", 16) ||
      contract.replace(/^con_/, "").toUpperCase().slice(0, 8),
    logo: override?.logoUrl ?? onChainLogo(meta ?? {})
  };
}

async function readTokenInfo(contract: string): Promise<TokenInfo> {
  const client = getClient();
  const meta = await client.getTokenMetadata(contract).catch(() => null);
  // The router reads get_metadata(), which can compute precision dynamically.
  const methods = await client.getContractMethods(contract);
  const metadata = methods.some((method) => method.name === "get_metadata")
    ? await client.call({ sender: "0".repeat(64), contract, function: "get_metadata", kwargs: {} })
    : null;
  const precisionRaw = metadata && typeof metadata === "object" && "precision" in metadata
    ? metadata.precision : null;
  const integerPrecision = typeof precisionRaw === "bigint" || Number.isSafeInteger(precisionRaw);
  const precision = integerPrecision && Number(precisionRaw) >= 0
    ? Math.min(30, Number(precisionRaw)) : null;
  return { ...tokenIdentity(contract, meta), precision };
}

/** Null when the balance is unknown: the node is busy, or there is no such token. */
export async function getBalance(contract: string, address: string): Promise<string | null> {
  return getClient().getBalance(address, { contract }).then(chainAmount).catch(() => null);
}

/**
 * Ask each token for the balance of the account. The index knows only what a
 * token has stored, which can leave out rewards the account already owns.
 * One after the other, because a node simulates only a few calls at once.
 */
export async function readCurrentBalances(
  contracts: string[], address: string, onBalance: (contract: string, balance: string) => boolean
): Promise<void> {
  for (const contract of contracts) {
    const balance = await getBalance(contract, address);
    if (balance !== null && !onBalance(contract, balance)) return;
  }
}

export async function getAllowance(
  contract: string,
  owner: string,
  spender: string
): Promise<string> {
  try {
    return await readAllowance(getClient(), contract, owner, spender);
  } catch {
    return "0";
  }
}

export async function readAllowance(
  client: ReturnType<typeof getClient>, contract: string, owner: string, spender: string
): Promise<string> {
  return chainAmount(await client.getState(contract, "approvals", [owner, spender]));
}

export function clearTokenCache(): void {
  memoryCache.clear();
}
