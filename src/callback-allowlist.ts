import { ERR, EventsError } from './catalog.js';

/**
 * Parses the owner's `allowedCallbackHosts` setting, given as a comma-separated list.
 * Entries are trimmed and lowercased; empty entries are dropped. An unset or blank value means no allowlist.
 */
export function parseAllowedCallbackHosts(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h.length > 0);
}

/**
 * When an allowlist is configured, the callback URL's hostname must match one of its entries exactly.
 * With no allowlist configured this does nothing, and the existing public-address checks still apply.
 * Throws EventsError(InvalidParams) when the host is not allowed.
 */
export function assertCallbackHostAllowed(url: URL, allowed: readonly string[]): void {
  if (allowed.length === 0) return;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!allowed.includes(host)) {
    throw new EventsError(ERR.InvalidParams, 'delivery.url host is not in the allowedCallbackHosts list configured by the owner.');
  }
}
