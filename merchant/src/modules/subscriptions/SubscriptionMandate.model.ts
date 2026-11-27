import { AllowNull, BelongsTo, Column, DataType, Default, ForeignKey, Model, PrimaryKey, Table } from "sequelize-typescript";
import { Merchant } from "../merchant/Merchant.model";
import { Subscription } from "./Subscription.model";

export enum MandateStatus {
  PENDING = "pending",
  VERIFIED = "verified",
  APPROVED = "approved",
  REJECTED = "rejected",
  DISABLED = "disabled",
  EXPIRED = "expired",
}

/** States in which a mandate is "live": still being set up, or ready to be charged. */
export const LIVE_MANDATE_STATUSES = [MandateStatus.PENDING, MandateStatus.VERIFIED, MandateStatus.APPROVED];

/**
 * A bank Direct Debit authority for subscription renewals (Paga Collect). Only ever charged when APPROVED.
 * The full bank account number is sent to Paga once and never stored here: only the last four digits.
 */
@Table({
  tableName: "subscription_mandates",
  timestamps: true,
})
export class SubscriptionMandate extends Model<SubscriptionMandate> {
  @PrimaryKey
  @Default(DataType.UUIDV4)
  @Column(DataType.UUID)
  declare id: string;

  @ForeignKey(() => Merchant)
  @AllowNull(false)
  @Column(DataType.UUID)
  declare merchantId: string;

  @ForeignKey(() => Subscription)
  @AllowNull(false)
  @Column(DataType.UUID)
  declare subscriptionId: string;

  // The payment-request reference we sent to Paga when creating the mandate (also what /status is asked about)
  @AllowNull(false)
  @Column(DataType.STRING(60))
  declare referenceNumber: string;

  // Our token for this mandate, sent as accountReference when charging
  @AllowNull(false)
  @Column(DataType.STRING(60))
  declare accountReference: string;

  @AllowNull(false)
  @Default(MandateStatus.PENDING)
  @Column(DataType.STRING(20))
  declare status: string;

  @AllowNull(true)
  @Column(DataType.STRING(100))
  declare bankId: string | null;

  @AllowNull(true)
  @Column(DataType.STRING(120))
  declare bankName: string | null;

  @AllowNull(true)
  @Column(DataType.STRING(4))
  declare accountLast4: string | null;

  // Highest amount one charge may take. Paga cannot raise it later, so it is set to the most expensive plan.
  @AllowNull(false)
  @Column(DataType.INTEGER)
  declare ceilingKobo: number;

  // What the customer must transfer from their bank to authorise the mandate
  @AllowNull(true)
  @Column(DataType.INTEGER)
  declare activationAmountKobo: number | null;

  @AllowNull(true)
  @Column(DataType.STRING(20))
  declare activationAccountNumber: string | null;

  @AllowNull(true)
  @Column(DataType.STRING(120))
  declare activationBankName: string | null;

  @AllowNull(true)
  @Column(DataType.DATE)
  declare expiresAt: Date | null;

  // Set when we asked Paga to disable it; the job keeps trying until Paga confirms
  @AllowNull(true)
  @Column(DataType.DATE)
  declare disableRequestedAt: Date | null;

  @AllowNull(true)
  @Column(DataType.DATE)
  declare disabledAt: Date | null;

  @AllowNull(true)
  @Column(DataType.DATE)
  declare lastCheckedAt: Date | null;

  @AllowNull(true)
  @Column(DataType.JSONB)
  declare metadata: Record<string, any> | null;

  @BelongsTo(() => Merchant)
  declare merchant: Merchant;

  @BelongsTo(() => Subscription)
  declare subscription: Subscription;
}
