import { Op, literal } from "sequelize";
import { Sequelize } from "sequelize-typescript";
import { DrugstoreOrder } from "./DrugstoreOrder.model";
import { sendStatusToCustomerSide } from "./DrugstoreOrder.service";

// One number shared by every instance, so only one of them runs the job at a time
const STATUS_SYNC_LOCK_ID = 7340413;
const BATCH = 50;
// Give up on a message after this many tries (about a day at the default interval) and leave it flagged for a person to look at
const MAX_ATTEMPTS = Number(process.env.DRUGSTORE_STATUS_SYNC_MAX_ATTEMPTS) || 1440;
// A message younger than this is probably still being sent by the request that created it
const MIN_AGE_MS = (Number(process.env.DRUGSTORE_STATUS_SYNC_MIN_AGE_SECONDS) || 20) * 1000;

export interface StatusSyncSummary {
  checked: number;
  sent: number;
  failed: number;
  gaveUp: number;
}

/**
 * Safety net for order status changes (cancelled, picked up, delivered...) that were saved here but never reached the customer's service
 * (it was down, the network dropped). A refund on a cancelled order depends on that message, so it must not be lost. Sending again is safe:
 * the customer's side treats a repeat as a repeat. A permanent refusal (4xx) is recorded and not retried forever.
 */
export const runStatusSyncOnce = async (): Promise<StatusSyncSummary> => {
  const summary: StatusSyncSummary = { checked: 0, sent: 0, failed: 0, gaveUp: 0 };
  const cutoff = new Date(Date.now() - MIN_AGE_MS).toISOString();
  const rows = await DrugstoreOrder.findAll({
    where: {
      isInstoreSales: false,
      [Op.and]: [literal(`"DrugstoreOrder"."metadata"->'statusSync'->>'pending' = 'true'`), literal(`"DrugstoreOrder"."metadata"->'statusSync'->>'since' < '${cutoff}'`)],
    },
    order: [["updatedAt", "ASC"]],
    limit: BATCH,
  });

  for (const order of rows) {
    summary.checked += 1;
    const meta = (order.metadata || {}) as Record<string, any>;
    const sync = meta.statusSync || {};
    try {
      await sendStatusToCustomerSide(order, String(sync.status || order.deliveryStatus), sync.note || null);
      summary.sent += 1;
    } catch (error: any) {
      const status = error?.response?.status;
      const attempts = Number(sync.attempts || 0) + 1;
      const permanent = typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
      const giveUp = permanent || attempts >= MAX_ATTEMPTS;
      await order.update({
        metadata: {
          ...meta,
          statusSync: {
            ...sync,
            pending: !giveUp,
            attempts,
            failedPermanently: giveUp,
            lastError: String(error?.response?.data?.message || error?.message || "send failed").slice(0, 300),
            lastAttemptAt: new Date().toISOString(),
          },
        },
      });
      if (giveUp) {
        summary.gaveUp += 1;
        console.error(`[StatusSync] gave up sending "${sync.status}" for order ${order.id}: ${status || ""} ${error?.message || ""}`);
      } else {
        summary.failed += 1;
      }
    }
  }
  return summary;
};

/** Run one pass, but only if no other instance is already doing so. */
export const runStatusSyncWithLock = async (sequelize: Sequelize): Promise<StatusSyncSummary | null> =>
  sequelize.transaction(async (t) => {
    const [rows]: any = await sequelize.query("SELECT pg_try_advisory_xact_lock(:id) AS locked", { replacements: { id: STATUS_SYNC_LOCK_ID }, transaction: t });
    if (!rows?.[0]?.locked) return null;
    return runStatusSyncOnce();
  });
