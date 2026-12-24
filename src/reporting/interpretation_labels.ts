import labels from "./interpretation_labels.json" with { type: "json" };

/** Translate the recorded overall category only at display time. */
export function interpretationLabel(code: unknown): string {
  if (typeof code !== "string" || !Object.hasOwn(labels, code)) {
    throw new Error(`Unknown functional interpretation level: ${String(code)}`);
  }
  return labels[code as keyof typeof labels];
}

export function interpretationBadge(code: unknown): string {
  const name = interpretationLabel(code);
  return `<span data-functional-resolution="${code}" style="display:inline-block;margin:10px 0 0;padding:6px 11px;border:1px solid #d5c4e5;border-radius:15px;background:#f3eef8;color:#45265f;font:12px Arial,Helvetica,sans-serif"><strong>Functional interpretation level:</strong> ${name}</span>`;
}
