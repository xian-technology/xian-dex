import { fixedUnits } from "@xian-tech/dex";

import { formatNumber } from "../lib/format";

interface Props {
  /** null: the node did not say. undefined: not asked yet, or nobody is connected. */
  value: string | null | undefined;
  onMax?(value: string): void;
}

export function Balance({ value, onMax }: Props) {
  if (value === undefined) return null;
  if (value === null) return <span className="muted small">Balance unknown</span>;
  return (
    <span className="muted small">
      Balance: <strong>{formatNumber(value)}</strong>{" "}
      {onMax && fixedUnits(value) > 0n && (
        <button className="link" onClick={() => onMax(value)}>
          Max
        </button>
      )}
    </span>
  );
}
