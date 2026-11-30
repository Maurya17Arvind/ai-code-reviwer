/**
 * Reads a single-use token from the URL fragment (`#token=…`) and removes it from the address bar at
 * once, so it is not kept in history or shown over someone's shoulder. Fragments never reach servers,
 * proxies or Referer headers (ADR-035).
 */
export function readFragmentToken(): string | null {
  if (typeof window === 'undefined') return null;
  const match = /(?:^#|&)token=([A-Za-z0-9_-]{20,200})/.exec(window.location.hash);
  if (match) history.replaceState(null, '', window.location.pathname);
  return match?.[1] ?? null;
}
