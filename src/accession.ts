const PROVIDER_PREFIXES = new Set(["SP", "TR", "REF", "GB", "EMB", "DBJ", "PIR", "PRF"]);

export function canonicalAccession(input: unknown): string {
  const raw = String(input ?? "").trim().toUpperCase();
  const parts = raw.split("|");
  const value = parts.length >= 2 && PROVIDER_PREFIXES.has(parts[0]) ? parts[1] : raw;
  return value.split(".", 1)[0];
}

export function canonicalAccessions(values: readonly unknown[]): string[] {
  return [...new Set(values.map(canonicalAccession).filter(Boolean))].sort();
}

// Bare accessions and Swiss-Prot/TrEMBL identifiers share a namespace.
// Strip numeric record versions, preserve isoforms, and keep other databases separate.
export function donorAccession(input: unknown): string {
  const raw = String(input ?? "").trim().toUpperCase();
  if (!raw || ["-", "?", "UNKNOWN", "NA", "N/A", "NULL"].includes(raw)) return "";
  const [db, accession] = raw.split("|");
  const value = accession === undefined ? raw : accession;
  if (!value) return "";
  const id = value.replace(/\.\d+$/, "");
  return accession === undefined || ["SP", "TR", "UNIPROTKB"].includes(db) ? id : db + "|" + id;
}
