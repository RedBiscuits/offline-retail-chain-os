const E164_REGEX = /^\+[1-9]\d{6,14}$/;
const VISUAL_SEPARATORS = /[\s\-.()]/g;

/**
 * Normalizes a human-entered phone number to strict E.164 (e.g. "+14155552671").
 * Common visual separators (spaces, dashes, dots, parentheses) are stripped.
 * The international "+" prefix is required because the country code cannot
 * be inferred reliably. Returns `null` when the number is not valid E.164.
 */
export function toE164(raw: string): string | null {
  const candidate = raw.trim().replace(VISUAL_SEPARATORS, '');
  return E164_REGEX.test(candidate) ? candidate : null;
}
