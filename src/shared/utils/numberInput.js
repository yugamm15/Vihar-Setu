/**
 * Number-field helpers: filter what the user types so letters and symbols never get in,
 * and validate on save. Use in onChangeText, e.g.
 *   onChangeText={(v) => setPhone(sanitizePhoneInput(v))}
 */

/** Keep only 0-9, optionally capped to `maxLength` digits. */
export const digitsOnly = (value, maxLength) => {
  const digits = String(value ?? '').replace(/\D/g, '');
  return maxLength ? digits.slice(0, maxLength) : digits;
};

/**
 * Indian mobile as typed or pasted: drops letters, spaces, '+', and a leading
 * +91 / 91 / 0, leaving at most 10 digits. "+91 98250 12345" → "9825012345".
 */
export const sanitizePhoneInput = (value) => {
  let digits = digitsOnly(value);
  if (digits.length > 10 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length > 10 && digits.startsWith('0')) digits = digits.slice(1);
  return digits.slice(0, 10);
};

/** A real Indian mobile number: 10 digits starting with 6, 7, 8 or 9. */
export const isValidIndianMobile = (value) => /^[6-9]\d{9}$/.test(sanitizePhoneInput(value));

/** Whole number field (age, counts…): digits only, no leading zeros. */
export const sanitizeIntegerInput = (value, maxLength) =>
  digitsOnly(value, maxLength).replace(/^0+(?=\d)/, '');

/**
 * Positive decimal field (thresholds, distances…): digits and a single '.',
 * e.g. "12a.5.6" → "12.56".
 */
export const sanitizeDecimalInput = (value, maxLength = 12) => {
  const cleaned = String(value ?? '').replace(/[^0-9.]/g, '');
  const firstDot = cleaned.indexOf('.');
  const result =
    firstDot === -1 ? cleaned : cleaned.slice(0, firstDot + 1) + cleaned.slice(firstDot + 1).replace(/\./g, '');
  return result.slice(0, maxLength);
};

/** True for a finite number ≥ 0 (and ≤ max when given). */
export const isValidPositiveNumber = (value, max) => {
  const text = String(value ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(text)) return false;
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 && (max == null || n <= max);
};
