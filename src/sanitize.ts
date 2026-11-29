// Control characters, format characters (bidi, zero-width) and line/paragraph separators.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * Makes text that came from the home (accessory and room names) safe to place
 * on a single line inside a fixed message format.
 */
export function sanitizeText(input: unknown, max = 80): string {
  if (typeof input !== 'string') return '';
  // Angle brackets become look-alikes so text from the home can never open or close a tag in the agent's context.
  const flat = input.replace(UNSAFE, ' ').replace(/</g, '‹').replace(/>/g, '›').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return flat.slice(0, max - 1) + '…';
}

/** Characteristic values can be free text chosen by a device or a third party (an input name, a track title). */
export function sanitizeValue<T>(v: T): T | string {
  return typeof v === 'string' ? sanitizeText(v) : v;
}
