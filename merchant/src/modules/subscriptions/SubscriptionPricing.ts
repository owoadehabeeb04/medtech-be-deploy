export const DAY_MS = 24 * 60 * 60 * 1000;

export const addDays = (date: Date, days: number): Date => new Date(date.getTime() + days * DAY_MS);

/** Dates travel through JSON and the database: compare them as instants, never as objects. */
export const sameInstant = (value: Date | string | null | undefined, other: Date | string | null | undefined): boolean => {
  if (!value || !other) return false;
  return new Date(value).getTime() === new Date(other).getTime();
};

export interface UpgradeQuote {
  /** What the merchant pays now, in kobo (whole kobo, rounded to nearest). */
  amountKobo: number;
  /** Share of the current period still unused, 0 to 1. */
  remainingFraction: number;
  remainingDays: number;
}

/**
 * Upgrade in the middle of a paid period: pay the price difference for the days left, and keep the renewal date.
 * Example: Bronze 5,000 to Gold 15,000 with 10 of 30 days left = (15,000 - 5,000) x 10/30 = 3,333.33.
 * Integer maths only (kobo x milliseconds stays far below 2^53), so the same inputs always give the same amount.
 */
export const quoteUpgrade = (input: { currentPriceKobo: number; newPriceKobo: number; periodStart: Date; periodEnd: Date; now: Date }): UpgradeQuote => {
  const total = input.periodEnd.getTime() - input.periodStart.getTime();
  if (!(total > 0)) throw new Error("The billing period is not valid");
  const remaining = Math.min(Math.max(input.periodEnd.getTime() - input.now.getTime(), 0), total);
  const difference = Math.max(0, input.newPriceKobo - input.currentPriceKobo);
  return {
    amountKobo: Math.round((difference * remaining) / total),
    remainingFraction: remaining / total,
    remainingDays: Math.round((remaining / DAY_MS) * 100) / 100,
  };
};
