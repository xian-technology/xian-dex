import { useState } from "react";

import type { TokenInfo } from "../lib/tokens";

interface Props {
  token: Pick<TokenInfo, "symbol" | "logo" | "contract"> | null;
  size?: number;
}

function colorFor(contract: string): string {
  let h = 0;
  for (let i = 0; i < contract.length; i++) h = (h * 31 + contract.charCodeAt(i)) % 360;
  return `hsl(${h}, 60%, 45%)`;
}

export function TokenIcon({ token, size = 28 }: Props) {
  const [broken, setBroken] = useState<string | null>(null);
  if (!token) {
    return (
      <span
        className="token-icon token-icon-empty"
        style={{ width: size, height: size, fontSize: size * 0.45 }}
      >
        ?
      </span>
    );
  }
  if (token.logo && token.logo !== broken) {
    return (
      <img
        src={token.logo}
        alt={token.symbol}
        className="token-icon"
        style={{ width: size, height: size }}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setBroken(token.logo)}
      />
    );
  }
  return (
    <span
      className="token-icon token-icon-fallback"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.36,
        background: colorFor(token.contract)
      }}
    >
      {[...token.symbol.toUpperCase()][0]}
    </span>
  );
}
