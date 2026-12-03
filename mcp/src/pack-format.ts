export function shardKey(value: string): string {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(value)) {
    hash = Math.imul(hash ^ byte, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0").slice(0, 3);
}

export function tokenize(value: string): string[] {
  const words = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 2 || /[^a-z]/.test(word));
  return [...new Set(words)].sort();
}

const QUERY_STOPWORDS = new Set([
  "about", "all", "and", "any", "are", "been", "being", "but", "can", "could",
  "did", "does", "for", "from", "had", "has", "have", "here", "how", "into",
  "may", "might", "must", "not", "off", "onto", "shall", "should", "some", "that",
  "the", "their", "them", "there", "these", "they", "this", "those", "was", "were",
  "what", "when", "where", "which", "who", "why", "will", "with", "without", "work",
  "working", "works", "would",
]);

export function queryTokens(value: string): string[] {
  const tokens = tokenize(value);
  const filtered = tokens.filter((token) => !QUERY_STOPWORDS.has(token));
  return filtered.length > 0 ? filtered : tokens;
}
