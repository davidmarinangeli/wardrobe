import { useEffect, useRef, useState } from "react";
import { formatTransfer } from "./cloudflare-r2-storage.js";

const INDETERMINATE_PHASES = new Set(["scanning", "swapping"]);

/**
 * The progress of one transfer (upload or download): a `<progress>` on the
 * bytes, indeterminate without totals or while scanning/swapping, and the
 * text line from `formatTransfer`. Screen readers hear only every 10% and the
 * phase changes (a separate polite live region), never every poll.
 */
export function TransferProgress({ transfer, label, indeterminate = false }) {
  const text = formatTransfer(transfer);
  const [announcement, setAnnouncement] = useState("");
  const lastRef = useRef({ phase: null, decile: -1 });
  const ratio = text?.ratio;
  const unknown = indeterminate || !text || ratio === null || INDETERMINATE_PHASES.has(transfer?.phase);

  useEffect(() => {
    if (!text) { lastRef.current = { phase: null, decile: -1 }; return; }
    const decile = ratio === null ? -1 : Math.floor(ratio * 10);
    const last = lastRef.current;
    if (transfer.phase !== last.phase || decile > last.decile) {
      setAnnouncement(ratio === null ? text.label : `${text.label}: ${Math.round(ratio * 100)}%`);
      lastRef.current = { phase: transfer.phase, decile };
    }
  }, [text?.label, transfer?.phase, ratio]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="r2-transfer">
      {unknown
        ? <progress aria-label={label} aria-valuetext={text?.line || label} />
        : <progress aria-label={label} max={Math.max(1, transfer.bytes)} value={Math.min(transfer.doneBytes, transfer.bytes)} aria-valuetext={text.line} />}
      <p className="r2-transfer__line">{text?.line || label}</p>
      <span className="sr-only" role="status" aria-live="polite">{announcement}</span>
    </div>
  );
}
