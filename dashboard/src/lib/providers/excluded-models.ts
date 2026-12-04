/**
 * Excluded-model patterns: `*` matches any run of characters, case-insensitive.
 * Matching is a left-to-right scan for each literal segment, so its cost stays linear in the
 * id for any pattern (a `*`-to-`.*` regex backtracks exponentially on patterns like `*a*a*b`).
 */
export function excludedModelMatcher(patterns: string[]): (modelId: string) => boolean {
  const compiled = patterns
    .map((pattern) => pattern.trim().toLowerCase())
    .filter((pattern) => pattern.length > 0)
    .map((pattern) => pattern.split("*"));
  return (modelId) => {
    const id = modelId.toLowerCase();
    return compiled.some((segments) => matchesSegments(id, segments));
  };
}

interface ModelMapping {
  upstreamName: string;
  alias: string;
}

/** The mappings a provider serves: those whose upstream name and alias both escape every excluded pattern. */
export function servedModels<T extends ModelMapping>(models: T[], patterns: string[]): T[] {
  const isExcluded = excludedModelMatcher(patterns);
  return models.filter((model) => !isExcluded(model.upstreamName) && !isExcluded(model.alias));
}

function matchesSegments(id: string, segments: string[]): boolean {
  const first = segments[0] ?? "";
  if (segments.length === 1) return id === first;
  const last = segments[segments.length - 1] ?? "";
  if (id.length < first.length + last.length || !id.startsWith(first) || !id.endsWith(last)) return false;

  let position = first.length;
  const end = id.length - last.length;
  for (let i = 1; i < segments.length - 1; i++) {
    const segment = segments[i] ?? "";
    const found = id.indexOf(segment, position);
    if (found < 0 || found + segment.length > end) return false;
    position = found + segment.length;
  }
  return true;
}
