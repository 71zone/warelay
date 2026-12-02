/** Parses a user-supplied URL that must be a plain https URL on `hostname` (no port, no credentials, no whitespace). */
export function siteUrl(value: string, label: string, hostname: string): URL {
  const text = value.trim();
  if (/[\s\u0000-\u001f\u007f]/.test(text)) throw new Error(`${label} must be a single https://${hostname} URL.`);
  let url: URL;
  try { url = new URL(text); } catch { throw new Error(`${label} must be an https://${hostname} URL.`); }
  if (url.protocol !== 'https:' || url.hostname !== hostname || url.port || url.username || url.password) throw new Error(`${label} must be an https://${hostname} URL without credentials.`);
  return url;
}

/** True when `url` is on `origin` and its pathname satisfies `path`. */
export function pathMatches(url: string, origin: string, path: RegExp): boolean {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin && path.test(parsed.pathname);
  } catch { return false; }
}
