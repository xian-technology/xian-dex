import { expect, it } from "vitest";
import page from "../../index.html?raw";
import nginx from "../../nginx.conf?raw";
import source from "../../public/_headers?raw";

/** The headers for every page, from the one file that says what they are. */
const headers = [...source.matchAll(/^ {2}([\w-]+): (.+)$/gm)].map(([, name, value]) => ({ name, value }));

it("nginx sends the same headers as the other hosts", () => {
  expect(headers.length).toBeGreaterThan(0);
  expect(nginx.match(/^add_header .*$/gm)).toEqual(headers.map(({ name, value }) => `add_header ${name} "${value}" always;`));
});

it("the page runs only its own scripts and cannot be put into a frame", async () => {
  const policy = headers.find(({ name }) => name === "Content-Security-Policy")?.value.split("; ") ?? [];
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(async ([, script]) => {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(script));
    return `'sha256-${btoa(String.fromCharCode(...new Uint8Array(hash)))}'`;
  });
  expect(policy).toContain(["script-src 'self'", ...await Promise.all(scripts)].join(" "));
  expect(policy).toContain("frame-ancestors 'none'");
  expect(headers).toContainEqual({ name: "X-Content-Type-Options", value: "nosniff" });
});
