import { beforeEach, describe, expect, it, vi } from "vitest";

const getBalance = vi.hoisted(() => vi.fn<(address: string, options: { contract: string }) => Promise<unknown>>());
const getTokenMetadata = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock("./xian", () => ({ getClient: () => ({ getBalance, getTokenMetadata, getContractMethods: async () => [] }) }));

import { clearTokenCache, getTokenInfo, readCurrentBalances, sortForPicker } from "./tokens";

describe("getTokenInfo", () => {
  beforeEach(clearTokenCache);

  it("cleans names that anybody can choose", async () => {
    getTokenMetadata.mockResolvedValue({ name: "L".repeat(400), symbol: "XIAN\u200b", logoSvg: null, logoUrl: null });
    const token = await getTokenInfo("con_fake");
    expect(token.symbol).toBe("XIAN");
    expect(token.name).toHaveLength(40);
  });

  it("falls back to the contract when nothing of the name is visible", async () => {
    getTokenMetadata.mockResolvedValue({ name: "\u200b", symbol: "\u2066", logoSvg: null, logoUrl: null });
    await expect(getTokenInfo("con_empty_token")).resolves.toMatchObject({ name: "con_empty_token", symbol: "EMPTY_TO" });
  });

  it("prefers a picture on the chain to one that tells its owner who is looking", async () => {
    getTokenMetadata.mockResolvedValue({ name: "A", symbol: "A", logoSvg: "<svg/>", logoUrl: "https://a.example/a.png" });
    await expect(getTokenInfo("con_a")).resolves.toMatchObject({ logo: "data:image/svg+xml;utf8,%3Csvg%2F%3E" });
    getTokenMetadata.mockResolvedValue({ name: "B", symbol: "B", logoSvg: null, logoUrl: "https://a.example/a.png" });
    await expect(getTokenInfo("con_b")).resolves.toMatchObject({ logo: "https://a.example/a.png" });
  });
});

describe("readCurrentBalances", () => {
  beforeEach(() => {
    getBalance.mockReset();
    getBalance.mockImplementation(async (_address, { contract }) => {
      if (contract === "con_broken") throw new Error("offline");
      return { __fixed__: contract === "con_rewards" ? "186.72" : "5" };
    });
  });

  it("reports what each token answers and skips one that does not", async () => {
    const seen: [string, string][] = [];

    await readCurrentBalances(["con_rewards", "con_broken", "currency"], "alice", (...row) => seen.push(row) > 0);

    expect(seen).toEqual([["con_rewards", "186.72"], ["currency", "5"]]);
    expect(getBalance).toHaveBeenCalledWith("alice", { contract: "con_rewards" });
  });

  it("stops when the reader has gone", async () => {
    await readCurrentBalances(["con_rewards", "currency"], "alice", () => false);

    expect(getBalance).toHaveBeenCalledOnce();
  });
});

describe("sortForPicker", () => {
  it("keeps the real XIAN above a token that a stranger sent a lot of", () => {
    const row = (contract: string, balance: number) => ({ info: { contract }, balance });
    const rows = [row("con_recent", 0), row("con_xian", 1e30), row("con_older", 0), row("con_mine", 3), row("currency", 0)];
    expect(sortForPicker(rows).map((r) => r.info.contract)).toEqual(
      ["currency", "con_xian", "con_mine", "con_recent", "con_older"]
    );
  });
});
