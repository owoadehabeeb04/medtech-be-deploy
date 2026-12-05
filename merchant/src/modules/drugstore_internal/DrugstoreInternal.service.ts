import { Op, Transaction } from "sequelize";
import { HttpException } from "@medtech/utils";
import { ProductCategoryService } from "../categories/ProductCategory.service";
import { Discount } from "../discounts/Discount.model";
import { DiscountService } from "../discounts/Discount.service";
import { Product } from "../products/Product.model";
import { ProductStatus } from "../../constants/enums";
import { MerchantSettings } from "../merchant_settings/MerchantSettings.model";
import { DrugstoreOrder } from "../drugstore_orders/DrugstoreOrder.model";
import { DrugstoreOrderItem } from "../drugstore_orders/DrugstoreOrderItem.model";
import { Merchant } from "../merchant/Merchant.model";
import { applicationConfig } from "../../config";
import { PharmacyReviewService } from "../pharmacy_reviews/PharmacyReview.service";
import { StoreDetails } from "../store_details/StoreDetails.model";
import { NotificationService, smsMoney } from "../../service/Notifications/Notification.service";

type ListProductsInput = {
  merchantId?: string;
  page?: number;
  limit?: number;
  search?: string;
  category?: string;
  categoryId?: string;
  brands?: string[];
  priceMin?: number;
  priceMax?: number;
  sortBy?: "createdAt" | "price" | "name";
  sortDirection?: "asc" | "desc";
};

type MerchantPaymentStatus = "pending" | "paid" | "failed";
type MerchantDeliveryStatus = "pending" | "picked_up" | "in_transit" | "delivered" | "cancelled";

type ReflectOrderPayload = {
  sourceOrderId: string;
  sourceSyncKey: string;
  paymentReference: string;
  paymentVerifiedAt?: string;
  paymentStatus?: string;
  deliveryStatus?: string;
  merchantId: string;
  fulfillmentMethod?: "delivery" | "pickup";
  user: { id: number; role: "consumer" | "doctor" };
  amounts: {
    subtotal: number;
    vatTotal: number;
    discountTotal: number;
    deliveryFee: number;
    serviceCharge?: number;
    totalAmount: number;
    currency: string;
  };
  delivery: {
    recipientName: string;
    recipientPhone: string;
    addressLine1: string;
    addressLine2?: string | null;
    city: string;
    state: string;
    landmark?: string | null;
    deliveryNote?: string | null;
    deliveryDate?: string | null;
    deliveryTimeSlot?: string | null;
  };
  discount?: {
    code?: string | null;
    discountId?: string | null;
  };
  items: Array<{
    merchantProductId: string;
    skuSnapshot?: string | null;
    productNameSnapshot: string;
    descriptionSnapshot?: string | null;
    brandSnapshot?: string | null;
    categorySnapshot?: string | null;
    imageUrlSnapshot?: string | null;
    unitPriceSnapshot: number;
    vatSnapshot: number;
    discountPercentageSnapshot: number;
    requiresPrescriptionSnapshot?: boolean;
    quantity: number;
    lineSubtotal: number;
    lineVatTotal: number;
    lineDiscountTotal: number;
    lineTotal: number;
  }>;
  placedAt?: string;
};

const toNumber = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const PAYMENT_STATUS_VALUES: MerchantPaymentStatus[] = ["pending", "paid", "failed"];
const DELIVERY_STATUS_VALUES: MerchantDeliveryStatus[] = [
  "pending",
  "picked_up",
  "in_transit",
  "delivered",
  "cancelled",
];

const toCanonicalValue = (value: unknown): string =>
  String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

const toValidDate = (value?: string | null): Date | null => {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
};

const resolvePaymentStatus = (value?: string): MerchantPaymentStatus => {
  const normalized = toCanonicalValue(value);
  if ((PAYMENT_STATUS_VALUES as string[]).includes(normalized)) {
    return normalized as MerchantPaymentStatus;
  }
  return "paid";
};

const resolveDeliveryStatus = (value?: string): MerchantDeliveryStatus => {
  const normalized = toCanonicalValue(value);
  const aliasMap: Record<string, MerchantDeliveryStatus> = {
    pickedup: "picked_up",
    intransit: "in_transit",
    canceled: "cancelled",
  };
  const candidate = aliasMap[normalized] || normalized;
  if ((DELIVERY_STATUS_VALUES as string[]).includes(candidate)) {
    return candidate as MerchantDeliveryStatus;
  }
  return "pending";
};

const resolveLegacyOrderStatus = (
  deliveryStatus: MerchantDeliveryStatus
): "new" | "processing" | "ready" | "delivered" | "cancelled" => {
  if (deliveryStatus === "delivered") return "delivered";
  if (deliveryStatus === "cancelled") return "cancelled";
  if (deliveryStatus === "picked_up" || deliveryStatus === "in_transit") return "ready";
  return "new";
};

const EARTH_RADIUS_KM = 6371;

const haversineKm = (lat1: number, lon1: number, lat2: number, lon2: number): number => {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(a));
};

export class DrugstoreInternalService {
  static async listProducts(input: ListProductsInput) {
    const page = Math.max(1, Number(input.page || 1));
    const limit = Math.max(1, Math.min(100, Number(input.limit || 20)));
    const offset = (page - 1) * limit;

    const where: any = { isActive: true };
    if (input.merchantId) {
      where.merchantId = input.merchantId;
    }

    if (input.search) {
      where[Op.or] = [
        { name: { [Op.iLike]: `%${input.search}%` } },
        { brand: { [Op.iLike]: `%${input.search}%` } },
        { sku: { [Op.iLike]: `%${input.search}%` } },
      ];
    }

    if (input.categoryId) {
      const matchingCategoryIds = await ProductCategoryService.getSelectableCategoryIdsForFilter(input.categoryId);
      where.categoryId = { [Op.in]: matchingCategoryIds };
    } else if (input.category) {
      where.category = input.category;
    }

    if (input.brands && input.brands.length > 0) {
      where.brand = { [Op.in]: input.brands };
    }

    if (input.priceMin !== undefined || input.priceMax !== undefined) {
      where.price = {};
      if (input.priceMin !== undefined) where.price[Op.gte] = input.priceMin;
      if (input.priceMax !== undefined) where.price[Op.lte] = input.priceMax;
    }

    const hasExplicitSort = input.sortBy !== undefined || input.sortDirection !== undefined;
    const sortBy = input.sortBy || (hasExplicitSort ? "createdAt" : "name");
    const sortDirection = input.sortDirection
      ? input.sortDirection === "asc"
        ? "ASC"
        : "DESC"
      : hasExplicitSort
        ? "DESC"
        : "ASC";
    const order = [[sortBy, sortDirection]] as any;

    const { rows, count } = await Product.findAndCountAll({
      where,
      limit,
      offset,
      order,
    });

    return {
      products: rows,
      pagination: {
        total: count,
        page,
        limit,
        totalPages: Math.ceil(count / limit),
      },
    };
  }

  static async getProduct(merchantId: string, productId: string) {
    const product = await Product.findOne({
      where: { merchantId, id: productId, isActive: true },
    });

    if (!product) {
      throw new HttpException(404, "Product not found");
    }

    return product;
  }

  static async getDistinctBrands(input: { category?: string; categoryId?: string; merchantId?: string }) {
    const where: any = { isActive: true, brand: { [Op.ne]: null } };
    if (input.categoryId) {
      const matchingCategoryIds = await ProductCategoryService.getSelectableCategoryIdsForFilter(input.categoryId);
      where.categoryId = { [Op.in]: matchingCategoryIds };
    } else if (input.category) where.category = input.category;
    if (input.merchantId) where.merchantId = input.merchantId;

    const rows = await Product.findAll({
      where,
      attributes: ["brand"],
      group: ["brand"],
      order: [["brand", "ASC"]],
    });

    return { brands: rows.map((row) => row.brand).filter(Boolean) };
  }

  /**
   * Cross-pharmacy top-selling products, ranked by cumulative purchaseCount. No merchantId
   * filter — products is a single shared table across all merchants, so this is a plain
   * top-N query rather than a fan-out across pharmacies.
   */
  static async getTopSellingProducts(limit: number) {
    const products = await Product.findAll({
      where: { isActive: true, purchaseCount: { [Op.gt]: 0 } },
      order: [
        ["purchaseCount", "DESC"],
        ["createdAt", "DESC"],
      ],
      limit,
    });

    return { products };
  }

  static async listNearbyPharmacies(input: {
    latitude?: number;
    longitude?: number;
    search?: string;
    page?: number;
    limit?: number;
    activeCarts?: Array<{ merchantId: string; itemCount: number; subtotal: number }>;
  }) {
    const page = Math.max(1, Number(input.page || 1));
    const limit = Math.max(1, Math.min(100, Number(input.limit || 20)));
    const offset = (page - 1) * limit;

    const where: any = { isActive: true, onboardingCompleted: true };
    if (input.search) {
      where[Op.or] = [
        { "$storeDetails.business_name$": { [Op.iLike]: `%${input.search}%` } },
        { "$storeDetails.city$": { [Op.iLike]: `%${input.search}%` } },
        { "$storeDetails.state$": { [Op.iLike]: `%${input.search}%` } },
      ];
    }

    // Distance filtering and sorting happen in memory, so pagination is applied after it.
    const rows = await Merchant.findAll({
      where,
      include: [
        { model: StoreDetails, required: false },
        { model: MerchantSettings, as: "settings", required: false },
      ],
      order: [["createdAt", "DESC"]],
    });

    const hasOrigin = input.latitude !== undefined && input.longitude !== undefined;
    const { defaultRadiusKm } = applicationConfig.nearbyPharmacies;

    const ratingByMerchantId = await PharmacyReviewService.getRatingSummaries(rows.map((merchant) => merchant.id));
    const activeCartByMerchantId = new Map((input.activeCarts || []).map((entry) => [entry.merchantId, entry]));

    const allItems = rows
      .filter((merchant) => merchant.settings?.storePreferences?.enableInHouseDelivery !== false)
      .map((merchant) => {
        const store = merchant.storeDetails;
        const settings = merchant.settings?.storePreferences;
        const activeCart = activeCartByMerchantId.get(merchant.id);

        const deliveryRadiusKm = toNumber(settings?.deliveryRadius) > 0 ? toNumber(settings?.deliveryRadius) : defaultRadiusKm;
        const hasCoordinates = store?.latitude != null && store?.longitude != null;
        const distanceKm =
          hasOrigin && hasCoordinates
            ? Math.round(haversineKm(input.latitude!, input.longitude!, store!.latitude!, store!.longitude!) * 10) / 10
            : null;

        return {
          id: merchant.id,
          businessName: store?.businessName || merchant.fullName,
          profilePictureUrl: merchant.profilePictureUrl || null,
          bannerUrl: store?.storeBannerUrl || null,
          businessAddress: store?.businessAddress || null,
          city: store?.city || null,
          state: store?.state || null,
          landmark: store?.landmark || null,
          latitude: store?.latitude ?? null,
          longitude: store?.longitude ?? null,
          distanceKm,
          deliveryRadiusKm,
          openHour: store?.openHour || null,
          closeHour: store?.closeHour || null,
          isOpen: !store?.vacation,
          deliveryFeePreview: toNumber(settings?.deliveryFlatFee || 0),
          supportsDelivery: Boolean(settings?.enableInHouseDelivery),
          supportsPickup: Boolean(settings?.enablePharmacyPickup),
          ratingSummary: ratingByMerchantId.get(merchant.id) || { averageRating: 0, reviewCount: 0 },
          cartCompatibility: activeCart
            ? {
                supported: true,
                itemCount: toNumber(activeCart.itemCount),
                subtotal: toNumber(activeCart.subtotal),
              }
            : null,
        };
      });

    // With a location, keep only pharmacies whose delivery radius reaches the caller (those
    // without stored coordinates can't be placed, so they drop out) and list the nearest first.
    const matched = hasOrigin
      ? allItems
          .filter((item) => item.distanceKm !== null && item.distanceKm <= item.deliveryRadiusKm)
          .sort((a, b) => (a.distanceKm as number) - (b.distanceKm as number))
      : allItems;

    const items = matched.slice(offset, offset + limit);

    return {
      items,
      pagination: {
        total: matched.length,
        page,
        limit,
        totalPages: Math.ceil(matched.length / limit),
      },
    };
  }

  static async getPharmacyProfile(merchantId: string) {
    const merchant = await Merchant.findOne({
      where: { id: merchantId, isActive: true, onboardingCompleted: true },
      include: [
        { model: StoreDetails, required: false },
        { model: MerchantSettings, as: "settings", required: false },
      ],
    });

    if (!merchant) {
      throw new HttpException(404, "Pharmacy not found");
    }

    const store = merchant.storeDetails;
    const settings = merchant.settings?.storePreferences;
    return {
      id: merchant.id,
      businessName: store?.businessName || merchant.fullName,
      description: store?.storeDescription || "",
      bannerUrl: store?.storeBannerUrl || merchant.profilePictureUrl || null,
      profilePictureUrl: merchant.profilePictureUrl || null,
      phoneNumber: `${merchant.phoneCountryCode || ""}${merchant.phoneNumber || ""}`,
      address: {
        line1: store?.businessAddress || null,
        city: store?.city || null,
        state: store?.state || null,
        landmark: store?.landmark || null,
        latitude: store?.latitude ?? null,
        longitude: store?.longitude ?? null,
        formattedAddress: store?.formattedAddress || null,
      },
      operations: {
        openHour: store?.openHour || null,
        closeHour: store?.closeHour || null,
        isOnVacation: Boolean(store?.vacation),
        supportsDelivery: Boolean(settings?.enableInHouseDelivery),
        supportsPickup: Boolean(settings?.enablePharmacyPickup),
      },
      settings: {
        enableInHouseDelivery: Boolean(settings?.enableInHouseDelivery),
        enablePharmacyPickup: Boolean(settings?.enablePharmacyPickup),
        deliveryFeeType: settings?.deliveryFeeType || "flat",
        deliveryFlatFee: toNumber(settings?.deliveryFlatFee),
        deliveryPricePerKm: toNumber(settings?.deliveryPricePerKm),
      },
      ratingSummary: await PharmacyReviewService.getRatingSummary(merchant.id),
    };
  }

  static async getPharmacyReviews(merchantId: string, page?: number, limit?: number) {
    await this.getPharmacyProfile(merchantId);
    const { items, pagination, ratingSummary } = await PharmacyReviewService.listForPharmacy(merchantId, page, limit);
    return { items, pagination, summary: ratingSummary };
  }

  static async createPharmacyReview(
    merchantId: string,
    input: { orderId: string; consumerId: string; consumerName: string; rating: number; comment?: string | null }
  ) {
    return PharmacyReviewService.createReview(merchantId, input);
  }

  static async listCategories(options: { parentId?: string; search?: string; includeChildren?: boolean } = {}) {
    if (options.search) {
      return ProductCategoryService.search(options.search);
    }

    return ProductCategoryService.list({
      parentId: options.parentId,
      includeChildren: options.includeChildren,
    });
  }

  static async validateDiscount(payload: {
    merchantId: string;
    code: string;
    orderAmount: number;
    productIds: string[];
  }) {
    return DiscountService.validateDiscountCode(payload.merchantId, {
      code: payload.code,
      orderAmount: payload.orderAmount,
      productIds: payload.productIds,
    });
  }

  private static resolveProductStatus(inventory: number, lowStockThreshold: number): ProductStatus {
    if (inventory <= 0) return ProductStatus.OUT_OF_STOCK;
    if (inventory <= lowStockThreshold) return ProductStatus.LOW_STOCK;
    return ProductStatus.IN_STOCK;
  }

  private static async decrementStock(
    merchantId: string,
    items: ReflectOrderPayload["items"],
    transaction: Transaction
  ) {
    const productIds = [...new Set(items.map((item) => item.merchantProductId))];
    const products = await Product.findAll({
      where: {
        merchantId,
        id: { [Op.in]: productIds },
      },
      transaction,
      lock: true,
    });

    if (products.length !== productIds.length) {
      throw new HttpException(409, "Some products no longer exist");
    }

    const settings = await MerchantSettings.findOne({ where: { merchantId }, transaction });
    const lowStockThreshold = settings?.storePreferences?.lowStockThreshold || 10;

    const productMap = new Map(products.map((product) => [product.id, product]));

    for (const item of items) {
      const product = productMap.get(item.merchantProductId);
      if (!product) {
        throw new HttpException(409, `Product ${item.merchantProductId} was not found`);
      }

      if (!product.isActive) {
        throw new HttpException(409, `Product ${product.name} is inactive`);
      }

      if (product.inventory < item.quantity) {
        throw new HttpException(409, `Insufficient stock for ${product.name}`);
      }

      const newInventory = product.inventory - item.quantity;
      const nextStatus = this.resolveProductStatus(newInventory, lowStockThreshold);

      await product.update(
        {
          inventory: newInventory,
          status: nextStatus,
          purchaseCount: product.purchaseCount + item.quantity,
        },
        { transaction }
      );
    }
  }

  private static async incrementDiscountUsage(
    merchantId: string,
    discountId: string | null | undefined,
    transaction: Transaction
  ) {
    if (!discountId) return;

    const discount = await Discount.findOne({
      where: { id: discountId, merchantId },
      transaction,
      lock: true,
    });

    if (!discount) {
      throw new HttpException(409, "Discount no longer exists");
    }

    await discount.update({ usageCount: discount.usageCount + 1 }, { transaction });
  }

  /**
   * The customer cancelled an order they had paid for, before the pharmacy started on it. Called by the customer's service, safe to repeat.
   * - never reflected here -> {found:false}: nothing to cancel (the customer's side stops the send itself)
   * - still "pending" -> cancelled, the stock goes back on the shelf and the discount use is given back, all in one transaction
   * - already cancelled -> {alreadyCancelled:true}: the same answer as success, so a retry after a lost reply works
   * - picked up, on its way or delivered -> 409, the order is already in motion and cannot be cancelled here
   */
  static async cancelOrderForCustomer(payload: { sourceOrderId?: string; reason?: string | null }) {
    const sourceOrderId = String(payload?.sourceOrderId || "").trim();
    if (!/^[0-9a-f-]{36}$/i.test(sourceOrderId)) {
      throw new HttpException(400, "sourceOrderId is required");
    }
    const sequelize = DrugstoreOrder.sequelize;
    if (!sequelize) throw new HttpException(500, "Database not initialized");

    return sequelize.transaction(async (transaction) => {
      const order = await DrugstoreOrder.findOne({ where: { sourceOrderId, isInstoreSales: false }, transaction, lock: true });
      if (!order) return { found: false, cancelled: false, alreadyCancelled: false, merchantOrderId: null as string | null };
      if (order.deliveryStatus === "cancelled") {
        return { found: true, cancelled: true, alreadyCancelled: true, merchantOrderId: order.id };
      }
      if (order.deliveryStatus !== "pending") {
        throw new HttpException(409, "The pharmacy has already started on this order, so it can no longer be cancelled");
      }

      const items = await DrugstoreOrderItem.findAll({ where: { orderId: order.id }, transaction });
      await this.restoreStock(order.merchantId, items, transaction);
      await this.releaseDiscountUsage(order.merchantId, order.discountId, transaction);

      const now = new Date().toISOString();
      await order.update(
        {
          deliveryStatus: "cancelled",
          status: "cancelled",
          metadata: {
            ...(order.metadata || {}),
            cancelledBy: "customer",
            cancelReason: payload.reason || null,
            restockedAt: now,
            lastDeliveryStatusChange: { from: "pending", to: "cancelled", note: payload.reason || "Cancelled by the customer", changedAt: now },
          },
        },
        { transaction }
      );
      return { found: true, cancelled: true, alreadyCancelled: false, merchantOrderId: order.id };
    });
  }

  /**
   * Put a cancelled order's stock (and discount use) back, ONCE. Used when the pharmacy itself cancels (restock by default) and by the
   * customer-cancel path's rule. Returns false if this order was already restocked. Call inside the transaction that cancels the order,
   * with the order row already locked.
   */
  static async restockOrderOnce(order: DrugstoreOrder, transaction: Transaction): Promise<boolean> {
    const meta = (order.metadata || {}) as Record<string, any>;
    if (meta.restockedAt) return false;
    const items = await DrugstoreOrderItem.findAll({ where: { orderId: order.id }, transaction });
    await this.restoreStock(order.merchantId, items, transaction);
    await this.releaseDiscountUsage(order.merchantId, order.discountId, transaction);
    return true;
  }

  /** Put the quantities of a cancelled order back. A product that no longer exists is skipped (nothing to restock). */
  private static async restoreStock(merchantId: string, items: DrugstoreOrderItem[], transaction: Transaction) {
    const ids = [...new Set(items.map((item) => item.merchantProductId))];
    if (ids.length === 0) return;
    const products = await Product.findAll({ where: { merchantId, id: { [Op.in]: ids } }, transaction, lock: true });
    const settings = await MerchantSettings.findOne({ where: { merchantId }, transaction });
    const lowStockThreshold = settings?.storePreferences?.lowStockThreshold || 10;
    const byId = new Map(products.map((product) => [product.id, product]));
    for (const item of items) {
      const product = byId.get(item.merchantProductId);
      if (!product) continue;
      const newInventory = product.inventory + Number(item.quantity);
      await product.update(
        {
          inventory: newInventory,
          status: this.resolveProductStatus(newInventory, lowStockThreshold),
          purchaseCount: Math.max(0, product.purchaseCount - Number(item.quantity)),
        },
        { transaction }
      );
    }
  }

  private static async releaseDiscountUsage(merchantId: string, discountId: string | null | undefined, transaction: Transaction) {
    if (!discountId) return;
    const discount = await Discount.findOne({ where: { id: discountId, merchantId }, transaction, lock: true });
    if (!discount) return;
    await discount.update({ usageCount: Math.max(0, discount.usageCount - 1) }, { transaction });
  }

  static async reflectPaidOrder(payload: ReflectOrderPayload) {
    if (!payload.sourceOrderId || !payload.sourceSyncKey || !payload.paymentReference) {
      throw new HttpException(400, "sourceOrderId, sourceSyncKey and paymentReference are required");
    }

    if (!payload.merchantId) {
      throw new HttpException(400, "merchantId is required");
    }

    if (!payload.items || payload.items.length === 0) {
      throw new HttpException(400, "Order items are required");
    }

    const existingBySyncKey = await DrugstoreOrder.findOne({ where: { sourceSyncKey: payload.sourceSyncKey } });
    if (existingBySyncKey) {
      return {
        merchantOrderId: existingBySyncKey.id,
        sourceOrderId: existingBySyncKey.sourceOrderId,
        idempotent: true,
      };
    }

    const existingBySourceOrder = await DrugstoreOrder.findOne({ where: { sourceOrderId: payload.sourceOrderId } });
    if (existingBySourceOrder) {
      return {
        merchantOrderId: existingBySourceOrder.id,
        sourceOrderId: existingBySourceOrder.sourceOrderId,
        idempotent: true,
      };
    }

    const sequelize = DrugstoreOrder.sequelize;
    if (!sequelize) {
      throw new HttpException(500, "Database not initialized");
    }

    let createdOrder: DrugstoreOrder;
    try {
      createdOrder = await sequelize.transaction(async (transaction) => {
        await this.decrementStock(payload.merchantId, payload.items, transaction);
        await this.incrementDiscountUsage(payload.merchantId, payload.discount?.discountId, transaction);

        const paymentStatus = resolvePaymentStatus(payload.paymentStatus);
        const deliveryStatus = resolveDeliveryStatus(payload.deliveryStatus);
        const paymentVerifiedAt = toValidDate(payload.paymentVerifiedAt) || new Date();
        const placedAt = toValidDate(payload.placedAt) || paymentVerifiedAt;

        const order = await DrugstoreOrder.create(
          {
            merchantId: payload.merchantId,
            fulfillmentMethod: payload.fulfillmentMethod === "pickup" ? "pickup" : "delivery",
            sourceOrderId: payload.sourceOrderId,
            sourceSyncKey: payload.sourceSyncKey,
            paymentReference: payload.paymentReference,
            sourceUserId: payload.user.id,
            sourceUserRole: payload.user.role,
            paymentVerifiedAt,
            paymentStatus,
            deliveryStatus,
            placedAt,
            subtotal: toNumber(payload.amounts?.subtotal),
            vatTotal: toNumber(payload.amounts?.vatTotal),
            discountTotal: toNumber(payload.amounts?.discountTotal),
            deliveryFee: toNumber(payload.amounts?.deliveryFee),
            serviceCharge: toNumber(payload.amounts?.serviceCharge),
            totalAmount: toNumber(payload.amounts?.totalAmount),
            currency: payload.amounts?.currency || "NGN",
            discountCode: payload.discount?.code || null,
            discountId: payload.discount?.discountId || null,
            recipientName: payload.delivery?.recipientName,
            recipientPhone: payload.delivery?.recipientPhone,
            addressLine1: payload.delivery?.addressLine1,
            addressLine2: payload.delivery?.addressLine2 || null,
            city: payload.delivery?.city,
            state: payload.delivery?.state,
            landmark: payload.delivery?.landmark || null,
            deliveryNote: payload.delivery?.deliveryNote || null,
            deliveryDate: payload.delivery?.deliveryDate || null,
            deliveryTimeSlot: payload.delivery?.deliveryTimeSlot || null,
            status: resolveLegacyOrderStatus(deliveryStatus),
            metadata: {
              placedAt,
            },
          },
          { transaction }
        );

        for (const item of payload.items) {
          await DrugstoreOrderItem.create(
            {
              orderId: order.id,
              merchantProductId: item.merchantProductId,
              skuSnapshot: item.skuSnapshot || null,
              productNameSnapshot: item.productNameSnapshot,
              descriptionSnapshot: item.descriptionSnapshot || null,
              brandSnapshot: item.brandSnapshot || null,
              categorySnapshot: item.categorySnapshot || null,
              imageUrlSnapshot: item.imageUrlSnapshot || null,
              unitPriceSnapshot: toNumber(item.unitPriceSnapshot),
              vatSnapshot: toNumber(item.vatSnapshot),
              discountPercentageSnapshot: toNumber(item.discountPercentageSnapshot),
              requiresPrescriptionSnapshot: Boolean(item.requiresPrescriptionSnapshot),
              quantity: toNumber(item.quantity),
              lineSubtotal: toNumber(item.lineSubtotal),
              lineVatTotal: toNumber(item.lineVatTotal),
              lineDiscountTotal: toNumber(item.lineDiscountTotal),
              lineTotal: toNumber(item.lineTotal),
            },
            { transaction }
          );
        }

        return order;
      });
    } catch (error: any) {
      if (error?.name === "SequelizeUniqueConstraintError") {
        const existing = await DrugstoreOrder.findOne({
          where: {
            [Op.or]: [{ sourceSyncKey: payload.sourceSyncKey }, { sourceOrderId: payload.sourceOrderId }],
          },
        });
        if (existing) {
          return {
            merchantOrderId: existing.id,
            sourceOrderId: existing.sourceOrderId,
            idempotent: true,
          };
        }
      }
      throw error;
    }

    void NotificationService.notify({
      merchantId: payload.merchantId,
      event: "orderPlaced",
      title: "New order received",
      body: `A new order worth ₦${toNumber(createdOrder.totalAmount).toLocaleString()} is waiting for your attention.`,
      smsText: `QuickMedic: New order worth ${smsMoney(toNumber(createdOrder.totalAmount))} is waiting for you. Open your dashboard.`,
      details: [`Total: ₦${toNumber(createdOrder.totalAmount).toLocaleString()}`, `Fulfilment: ${createdOrder.fulfillmentMethod}`, `Reference: ${createdOrder.paymentReference || createdOrder.sourceOrderId}`],
      data: {
        type: "new_order",
        orderId: createdOrder.id,
        sourceOrderId: createdOrder.sourceOrderId,
        paymentReference: createdOrder.paymentReference,
        totalAmount: createdOrder.totalAmount,
        currency: createdOrder.currency,
        fulfillmentMethod: createdOrder.fulfillmentMethod,
      },
    });

    return {
      merchantOrderId: createdOrder.id,
      sourceOrderId: createdOrder.sourceOrderId,
      idempotent: false,
    };
  }
}
