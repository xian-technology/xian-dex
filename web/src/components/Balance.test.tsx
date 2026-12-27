import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { lacks } from "../lib/amounts";
import { Balance } from "./Balance";

const text = (value: string | null | undefined) =>
  renderToStaticMarkup(<Balance value={value} onMax={() => undefined} />).replace(/<[^>]*>/g, "").trim();

describe("Balance", () => {
  it("tells unknown from nothing, and offers Max only for what there is", () => {
    expect(text("12.5")).toBe("Balance: 12.5 Max");
    expect(text("0")).toBe("Balance: 0");
    expect(text(null)).toBe("Balance unknown");
    expect(text(undefined)).toBe("");
  });
});

describe("lacks", () => {
  it("compares only a balance that is known", () => {
    expect(lacks("1", "2")).toBe(true);
    expect(lacks("2", "2")).toBe(false);
    expect(lacks(null, "2")).toBe(false);
    expect(lacks(undefined, "2")).toBe(false);
  });
});
