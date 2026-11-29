// Control characters, format characters (bidi, zero-width) and line/paragraph separators.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * Makes text that came from the home (accessory and room names) safe to place
 * on a single line inside a fixed message format.
 */
export function sanitizeText(input: unknown, max = 80): string {
  if (typeof input !== 'string') return '';
  const flat = input.replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return flat.slice(0, max - 1) + '…';
}
