import { NotificationService } from "../../service/Notifications/Notification.service";

export type SubscriptionNotice =
  | "renewed"
  | "payment_failed"
  | "renewal_due"
  | "expired"
  | "upgraded"
  | "mandate_approved"
  | "mandate_rejected";

const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
const smsNaira = (kobo: number) => `NGN ${(kobo / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
const day = (date: Date | null | undefined) => (date ? new Date(date).toISOString().split("T")[0] : "");

export interface SubscriptionNoticeInput {
  merchantId: string;
  planName: string;
  amountKobo?: number;
  periodEnd?: Date | null;
  graceEndsAt?: Date | null;
  reference?: string;
  reason?: string;
}

/**
 * One place for every subscription alert (email, SMS and desktop, each only if the owner switched it on under
 * Settings > Notifications > subscriptionAlert). Never throws: an alert failing must not undo a payment.
 */
export const notifySubscription = (kind: SubscriptionNotice, input: SubscriptionNoticeInput): void => {
  const amount = input.amountKobo !== undefined ? naira(input.amountKobo) : "";
  const details: string[] = [`Plan: ${input.planName}`];
  if (input.amountKobo !== undefined) details.push(`Amount: ${amount}`);
  if (input.periodEnd) details.push(`Paid until: ${day(input.periodEnd)}`);
  if (input.reference) details.push(`Reference: ${input.reference}`);

  let title = "";
  let body = "";
  let sms = "";
  switch (kind) {
    case "renewed":
      title = "Subscription renewed";
      body = `Your ${input.planName} plan is active until ${day(input.periodEnd)}. ${amount} was paid.`;
      sms = `QuickMedic: your ${input.planName} plan is renewed until ${day(input.periodEnd)}.`;
      break;
    case "upgraded":
      title = "Plan upgraded";
      body = `You are now on the ${input.planName} plan. ${amount} was paid. Your renewal date stays ${day(input.periodEnd)}.`;
      sms = `QuickMedic: you are now on the ${input.planName} plan.`;
      break;
    case "payment_failed":
      title = "Subscription payment failed";
      body = `We could not collect ${amount} for your ${input.planName} plan${input.reason ? ` (${input.reason})` : ""}. Your plan stays active until ${day(input.graceEndsAt)}. Open QuickMedic > Subscription and tap Renew now to pay.`;
      sms = `QuickMedic: we could not collect your ${input.planName} plan payment. Pay in the app before ${day(input.graceEndsAt)} to keep your plan.`;
      break;
    case "renewal_due":
      title = "Your subscription renews soon";
      body = `Your ${input.planName} plan ends on ${day(input.periodEnd)}. Renewal is ${amount}. Open QuickMedic > Subscription and tap Renew now to pay, or set up automatic renewal from your bank account.`;
      sms = `QuickMedic: your ${input.planName} plan ends on ${day(input.periodEnd)}. Renew in the app (${smsNaira(input.amountKobo || 0)}).`;
      break;
    case "expired":
      title = "Subscription ended";
      body = `Your ${input.planName} plan has ended and your account is now on the Free plan. You can subscribe again any time.`;
      sms = `QuickMedic: your ${input.planName} plan ended. You are now on the Free plan.`;
      break;
    case "mandate_approved":
      title = "Automatic renewal is ready";
      body = `Your bank approved automatic renewal. Your ${input.planName} plan will renew from your bank account.`;
      sms = "QuickMedic: automatic renewal from your bank is now active.";
      break;
    case "mandate_rejected":
      title = "Automatic renewal was not approved";
      body = "Your bank did not approve automatic renewal. Your plan will not renew automatically; you can set it up again or pay each renewal in the app.";
      sms = "QuickMedic: your bank did not approve automatic renewal. Set it up again in the app.";
      break;
  }

  void NotificationService.notify({
    merchantId: input.merchantId,
    event: "subscriptionAlert",
    title,
    body,
    smsText: sms.slice(0, 160),
    details,
    data: { type: `subscription_${kind}`, plan: input.planName, reference: input.reference || null },
  }).catch((error: any) => console.error("[Subscription] notification failed:", error?.message || error));
};
