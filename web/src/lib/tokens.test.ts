import { beforeEach, describe, expect, it, vi } from "vitest";

const getBalance = vi.hoisted(() => vi.fn<(address: string, options: { contract: string }) => Promise<unknown>>());
vi.mock("./xian", () => ({ getClient: () => ({ getBalance }) }));

import { readCurrentBalances } from "./tokens";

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
