/** Deterministic, model-independent token estimate for hard preflight budgeting. */
export function estimateResearchTokens(text: string): number {
  const normalized = text.normalize("NFKC").trim();
  if (!normalized) return 0;
  let tokens = 0;
  let latinRun = 0;
  const flushLatin = () => {
    if (latinRun > 0) tokens += Math.ceil(latinRun / 4);
    latinRun = 0;
  };
  for (const character of normalized) {
    if (/\s/u.test(character)) {
      flushLatin();
    } else if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(character)) {
      flushLatin();
      tokens += 1;
    } else if (/[\p{L}\p{N}_]/u.test(character)) {
      latinRun += character.length;
    } else {
      flushLatin();
      tokens += 1;
    }
  }
  flushLatin();
  return Math.max(1, tokens);
}

export function normalizedResearchTerms(text: string): string[] {
  const normalized = text.normalize("NFKC").toLocaleLowerCase("en-US");
  const terms: string[] = [];
  for (const match of normalized.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[\p{L}\p{N}_]+/gu)) {
    terms.push(match[0]);
  }
  return [...new Set(terms)].sort();
}

export function researchTermJaccard(left: readonly string[], right: readonly string[]): number {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  if (leftSet.size === 0 && rightSet.size === 0) return 1;
  let intersection = 0;
  for (const term of leftSet) if (rightSet.has(term)) intersection += 1;
  return intersection / (leftSet.size + rightSet.size - intersection);
}
