/** Search tokenization (accent/case-insensitive, prefix tokens for type-ahead). */
export function normalizeText(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, " ")
    .trim();
}

export function searchTokens(...parts: Array<string | undefined | null>): string[] {
  const out = new Set<string>();
  for (const p of parts) {
    if (!p) continue;
    for (const w of normalizeText(p).split(" ")) {
      if (!w) continue;
      for (let n = 2; n <= Math.min(w.length, 12); n++) out.add(w.slice(0, n));
      if (w.length === 1) out.add(w);
      if (w.length > 12) out.add(w);
    }
  }
  return [...out].slice(0, 200);
}

export function queryTokens(q: string): string[] {
  return normalizeText(q)
    .split(" ")
    .filter(Boolean)
    .map((w) => (w.length > 12 ? w.slice(0, 12) : w));
}
