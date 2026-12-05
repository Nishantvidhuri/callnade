/**
 * Format a credit balance for display. Whole numbers render without
 * decimals; fractional numbers render to 2 decimals. Avoids JS
 * floating-point artifacts like "9943.600000000002".
 */
export function fmtCredits(n) {
  const v = Number(n) || 0;
  if (Number.isInteger(v)) return String(v);
  // Round to 2 decimals; the toFixed call also kills the FP drift.
  return v.toFixed(2);
}

/**
 * Format a wallet / earnings balance: always 2 decimals (82.00, 82.51)
 * so the paise credited by UPI top-ups are visible.
 */
export function fmtWallet(n) {
  return (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);
}
