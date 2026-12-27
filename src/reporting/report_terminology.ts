// Only narrative fields are formatted. Preserve citations, source keys and raw responses.
const proseFields = new Set([
  "displayTitle", "displayDescription", "statement", "supportExplanation",
  "openQuestions", "reason", "explanation", "finding", "contribution",
]);

function formatProse(text: string): string {
  // Skip URLs and qualified identifiers such as biolm:donor:... in older prose.
  return text.replace(/https?:\/\/\S+|(?<![\w:/])biolm(s?)\b(?!:\S|\/)/gi,
    (match, plural) => plural === undefined ? match : plural ? "PLMs" : "PLM");
}

export function reportTerminology<T extends Record<string, unknown>>(input: T): T {
  const result = structuredClone(input);
  function visit(record: Record<string, unknown>) {
    for (const [key, value] of Object.entries(record)) {
      if (proseFields.has(key) && typeof value === "string") {
        record[key] = formatProse(value);
      } else if (key === "openQuestions" && Array.isArray(value)) {
        record[key] = value.map(formatProse);
      } else if (value && typeof value === "object") {
        visit(value as Record<string, unknown>);
      }
    }
  }
  visit(result);
  return result;
}
