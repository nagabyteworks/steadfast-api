// Server-side triggers must act on a price the monitor saw moments ago, not a replayed or delayed one.
export const MAX_QUOTE_AGE_MS = 5_000;
const MAX_CLOCK_SKEW_MS = 2_000;

export const isFreshQuote = (quoteAt: unknown, now = Date.now()) =>
  typeof quoteAt === "number" && Number.isFinite(quoteAt) &&
  now - quoteAt <= MAX_QUOTE_AGE_MS && quoteAt - now <= MAX_CLOCK_SKEW_MS;
