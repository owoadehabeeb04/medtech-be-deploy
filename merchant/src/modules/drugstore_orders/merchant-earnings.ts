type Amount = string | number | null | undefined;

export type MerchantOrderAmounts = {
  totalAmount: Amount;
  vatTotal?: Amount;
  serviceCharge?: Amount;
  deliveryStatus?: string | null;
  paymentStatus?: string | null;
};

/**
 * An order counts as money earned only if it was paid AND not cancelled. A paid order that is cancelled has been refunded to the
 * customer (the pharmacy cancelled it, or the customer did before pickup), so it earns nothing and carries no commission.
 */
export const countsAsEarned = (order: { paymentStatus?: string | null; deliveryStatus?: string | null }): boolean =>
  order.paymentStatus === "paid" && order.deliveryStatus !== "cancelled";

const amount = (value: Amount): number => {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number : 0;
};

/** Discounted item sales plus the pharmacy's delivery fee, before any separate commission. */
export const calculateMerchantOrderEarnings = (order: MerchantOrderAmounts): number =>
  order.deliveryStatus === "cancelled"
    ? 0
    : Number((amount(order.totalAmount) - amount(order.vatTotal) - amount(order.serviceCharge)).toFixed(2));
