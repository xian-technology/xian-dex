import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { expect, it } from "vitest";

import { SettingsProvider } from "../hooks/useSettings";
import { ToastProvider } from "../hooks/useToasts";
import { WalletProvider } from "../hooks/useWallet";
import Swap from "./Swap";

const amountField = (link: string) =>
  /aria-label="From amount"[^>]*value="([^"]*)"/.exec(renderToStaticMarkup(
    <ToastProvider><SettingsProvider><WalletProvider>
      <MemoryRouter initialEntries={[link]}><Swap /></MemoryRouter>
    </WalletProvider></SettingsProvider></ToastProvider>
  ))?.[1];

// Filled in later, it came back after every swap, and one more click swapped the same amount again.
it("starts with the amount of a link", () => {
  expect(amountField("/swap?from=currency&to=con_usd&amount=12.5")).toBe("12.5");
  for (const amount of ["", "0", "-1", "1,5", "abc"]) {
    expect(amountField(`/swap?amount=${amount}`)).toBe("");
  }
});
