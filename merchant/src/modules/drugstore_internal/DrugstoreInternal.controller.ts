import { NextFunction, Request, Response } from "express";
import { HttpException } from "@medtech/utils";
import { DrugstoreInternalService } from "./DrugstoreInternal.service";
import { ProductCategoryService } from "../categories/ProductCategory.service";

const requiredQuery = (req: Request, key: string): string => {
  const value = String(req.query[key] || "").trim();
  if (!value) {
    throw new HttpException(400, `${key} query param is required`);
  }
  return value;
};

const parseBrands = (value: unknown): string[] | undefined => {
  if (Array.isArray(value)) return value.map((v) => String(v)).filter(Boolean);
  if (typeof value === "string" && value.trim()) {
    return value
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return undefined;
};

export const listProducts = async (req: Request, res: Response, next: NextFunction) => {
  try {
    // merchantId is optional here on purpose: omitting it browses/searches across every
    // pharmacy (used by the consumer app's global search and category drill-down), while
    // supplying it scopes the listing to a single pharmacy's catalog as before.
    const merchantId = req.query.merchantId ? String(req.query.merchantId).trim() : undefined;

    const data = await DrugstoreInternalService.listProducts({
      merchantId,
      page: Number(req.query.page || 1),
      limit: Number(req.query.limit || 20),
      search: req.query.search ? String(req.query.search) : undefined,
      category: req.query.category ? String(req.query.category) : undefined,
      categoryId: req.query.categoryId ? String(req.query.categoryId) : undefined,
      brands: parseBrands(req.query.brand),
      priceMin: req.query.priceMin !== undefined ? Number(req.query.priceMin) : undefined,
      priceMax: req.query.priceMax !== undefined ? Number(req.query.priceMax) : undefined,
      sortBy: req.query.sortBy ? (String(req.query.sortBy) as any) : undefined,
      sortDirection: req.query.sortDirection ? (String(req.query.sortDirection) as any) : undefined,
    });
    data.products = await ProductCategoryService.attachCategoryHierarchy(data.products);

    res.status(200);
    res.response = {
      statusCode: 200,
      message: "Products retrieved successfully",
      data,
    };
    return next();
  } catch (error) {
    return next(error);
  }
};
/**
 * @swagger
 * /api/v1/merchant/internal/drugstore/top-selling-products:
 *   get:
 *     summary: "Get top selling products"
 *     description: "Signed service-to-service merchant endpoint."
 *     operationId: "merchant_get_api_v1_merchant_internal_drugstore_top_selling_products"
 *     tags: ["Internal Drugstore"]
 *     security: [{ internalAuth: [] }]
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: "#/components/schemas/InternalTopSellingProductsResponse"
 *       400:
 *         description: "Invalid request or validation failed"
 *       401:
 *         description: "Missing or invalid internal authentication signature"
 */

/**
 * @swagger
 * /api/v1/merchant/internal/drugstore/product-brands:
 *   get:
 *     summary: "Get distinct brands"
 *     description: "Signed service-to-service endpoint. Returns brands available in active products, optionally filtered by merchantId and a global categoryId. A category group includes products from all selectable descendants."
 *     operationId: "merchant_get_api_v1_merchant_internal_drugstore_product_brands"
 *     tags: ["Internal Drugstore"]
 *     security: [{ internalAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: merchantId
 *         required: false
 *         description: "Scope brands to one pharmacy. Omit for cross-pharmacy results."
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: categoryId
 *         required: false
 *         description: "Global category ID. A group includes products in all selectable descendant categories; a detailed category filters to that category."
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: category
 *         required: false
 *         description: "Legacy category name filter retained during product migration; prefer categoryId."
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: "#/components/schemas/InternalDistinctBrandsResponse"
 *       400:
 *         description: "Invalid request or validation failed"
 *       401:
 *         description: "Missing or invalid internal authentication signature"
 */

/**
 * @swagger
 * /api/v1/merchant/internal/drugstore/products:
 *   get:
 *     summary: "List products"
 *     description: "Signed service-to-service endpoint. Products default to name-ascending order when no sort options are supplied; explicit sortBy/sortDirection values retain their existing behavior. Omit merchantId for cross-pharmacy catalog search. A categoryId may identify a group or a detailed category; groups include products from all selectable descendants."
 *     operationId: "merchant_get_api_v1_merchant_internal_drugstore_products"
 *     tags: ["Internal Drugstore"]
 *     security: [{ internalAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: merchantId
 *         required: false
 *         description: "Scope products to one pharmacy. Omit for cross-pharmacy results."
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: categoryId
 *         required: false
 *         description: "Global category ID from the taxonomy API. A group includes products in all selectable descendant categories; a detailed category filters to that category."
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: category
 *         required: false
 *         description: "Legacy category name filter retained during migration; prefer categoryId."
 *         schema: { type: string }
 *       - in: query
 *         name: search
 *         required: false
 *         schema: { type: string }
 *       - in: query
 *         name: brand
 *         required: false
 *         description: "Comma-separated brand names."
 *         schema: { type: string }
 *       - in: query
 *         name: page
 *         required: false
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         required: false
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 20 }
 *       - in: query
 *         name: sortBy
 *         required: false
 *         description: "When neither sorting option is supplied, products default to name ascending."
 *         schema: { type: string, enum: [createdAt, price, name] }
 *       - in: query
 *         name: sortDirection
 *         required: false
 *         description: "Existing sort defaults apply whenever either sort option is supplied."
 *         schema: { type: string, enum: [asc, desc] }
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: "#/components/schemas/InternalListProductsResponse"
 *       400:
 *         description: "Invalid request or validation failed"
 *       401:
 *         description: "Missing or invalid internal authentication signature"
 */

/**
 * @swagger
 * /api/v1/merchant/internal/drugstore/products/{productId}:
 *   get:
 *     summary: "Get product"
 *     description: "Signed service-to-service merchant endpoint."
 *     operationId: "merchant_get_api_v1_merchant_internal_drugstore_products_productId"
 *     tags: ["Internal Drugstore"]
 *     security: [{ internalAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: productId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: "#/components/schemas/InternalProductResponse"
 *       400:
 *         description: "Invalid request or validation failed"
 *       401:
 *         description: "Missing or invalid internal authentication signature"
 *       404:
 *         description: "Requested resource was not found"
 */

/**
 * @swagger
 * /api/v1/merchant/internal/drugstore/categories:
 *   get:
 *     summary: "List categories"
 *     description: "Signed service-to-service endpoint for the single platform-wide taxonomy. Category results and descendants are alphabetized by display name at each sibling level. Omit parentId to return the five roots; pass parentId to drill into one level; pass search to return matching nodes with breadcrumbs and descendants. Breadcrumbs remain root-to-leaf."
 *     operationId: "merchant_get_api_v1_merchant_internal_drugstore_categories"
 *     tags: ["Internal Drugstore"]
 *     security: [{ internalAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: parentId
 *         required: false
 *         description: "Return direct children of this category ID."
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: search
 *         required: false
 *         description: "Search category names or stable keys, for example Veterinary or Shampoo."
 *         schema: { type: string }
 *       - in: query
 *         name: includeChildren
 *         required: false
 *         description: "When true, include the nested active descendant tree in each returned node."
 *         schema: { type: boolean, default: false }
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: "#/components/schemas/InternalCategoriesResponse"
 *       400:
 *         description: "Invalid request or validation failed"
 *       401:
 *         description: "Missing or invalid internal authentication signature"
 */

/**
 * @swagger
 * /api/v1/merchant/internal/drugstore/nearby-pharmacies:
 *   get:
 *     summary: "List nearby pharmacies"
 *     description: "Signed service-to-service merchant endpoint. With latitude and longitude, only pharmacies whose store address was verified (has coordinates) and whose delivery radius reaches the caller are returned, nearest first, each with distanceKm. A pharmacy's radius is its own deliveryRadius setting (km), or NEARBY_DEFAULT_RADIUS_KM (default 10) when unset. Without coordinates every eligible pharmacy is returned and distanceKm is null. Eligible means active, onboarding completed, and in-house delivery not switched off. Pagination totals count the filtered results."
 *     operationId: "merchant_get_api_v1_merchant_internal_drugstore_nearby_pharmacies"
 *     tags: ["Internal Drugstore"]
 *     security: [{ internalAuth: [] }]
 *     parameters:
 *       - { in: query, name: latitude, schema: { type: number, minimum: -90, maximum: 90 }, description: "Caller latitude. Send together with longitude." }
 *       - { in: query, name: longitude, schema: { type: number, minimum: -180, maximum: 180 }, description: "Caller longitude." }
 *       - { in: query, name: search, schema: { type: string }, description: "Matches business name, city or state." }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *       - { in: query, name: activeCarts, schema: { type: string }, description: "JSON array of the caller's active carts, used for cartCompatibility." }
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: "#/components/schemas/InternalNearbyPharmaciesResponse"
 *       400:
 *         description: "Invalid request or validation failed"
 *       401:
 *         description: "Missing or invalid internal authentication signature"
 */

/**
 * @swagger
 * /api/v1/merchant/internal/drugstore/pharmacies/{merchantId}:
 *   get:
 *     summary: "Get pharmacy profile"
 *     description: "Signed service-to-service merchant endpoint."
 *     operationId: "merchant_get_api_v1_merchant_internal_drugstore_pharmacies_merchantId"
 *     tags: ["Internal Drugstore"]
 *     security: [{ internalAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: merchantId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: "#/components/schemas/InternalPharmacyProfileResponse"
 *       400:
 *         description: "Invalid request or validation failed"
 *       401:
 *         description: "Missing or invalid internal authentication signature"
 *       404:
 *         description: "Requested resource was not found"
 */

/**
 * @swagger
 * /api/v1/merchant/internal/drugstore/pharmacies/{merchantId}/reviews:
 *   post:
 *     summary: "Create a pharmacy review"
 *     description: "Signed service-to-service endpoint called by experience_1 after it has checked that the order belongs to the consumer and was delivered. One review per orderId."
 *     operationId: "merchant_post_api_v1_merchant_internal_drugstore_pharmacies_merchantId_reviews"
 *     tags: ["Internal Drugstore"]
 *     security: [{ internalAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: merchantId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: "#/components/schemas/CreatePharmacyReviewInternalRequest"
 *     responses:
 *       201:
 *         description: "Review created"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: "#/components/schemas/PharmacyReview"
 *       400:
 *         description: "Missing fields, rating not 1-5, or comment over 1000 characters"
 *       401:
 *         description: "Missing or invalid internal authentication signature"
 *       404:
 *         description: "Pharmacy not found"
 *       409:
 *         description: "This order has already been reviewed"
 *   get:
 *     summary: "Get pharmacy reviews"
 *     description: "Signed service-to-service merchant endpoint. Reviews newest first; summary holds the real average rating and review count."
 *     operationId: "merchant_get_api_v1_merchant_internal_drugstore_pharmacies_merchantId_reviews"
 *     tags: ["Internal Drugstore"]
 *     security: [{ internalAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: merchantId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: "#/components/schemas/InternalPharmacyReviewsResponse"
 *       400:
 *         description: "Invalid request or validation failed"
 *       401:
 *         description: "Missing or invalid internal authentication signature"
 *       404:
 *         description: "Requested resource was not found"
 */

/**
 * @swagger
 * /api/v1/merchant/internal/drugstore/discounts/validate:
 *   post:
 *     summary: "Validate discount"
 *     description: "Signed service-to-service merchant endpoint."
 *     operationId: "merchant_post_api_v1_merchant_internal_drugstore_discounts_validate"
 *     tags: ["Internal Drugstore"]
 *     security: [{ internalAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: "#/components/schemas/ValidateInternalDiscountRequest"
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: "#/components/schemas/ValidateDiscountCodeResponse"
 *       400:
 *         description: "Invalid request or validation failed"
 *       401:
 *         description: "Missing or invalid internal authentication signature"
 *       409:
 *         description: "Business rule conflict"
 */

/**
 * @swagger
 * /api/v1/merchant/internal/drugstore/orders/reflect:
 *   post:
 *     summary: "Reflect order"
 *     description: "Signed service-to-service merchant endpoint."
 *     operationId: "merchant_post_api_v1_merchant_internal_drugstore_orders_reflect"
 *     tags: ["Internal Drugstore"]
 *     security: [{ internalAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: "#/components/schemas/ReflectDrugstoreOrderRequest"
 *     responses:
 *       200:
 *         description: "Request completed successfully"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: "#/components/schemas/InternalReflectOrderResponse"
 *       400:
 *         description: "Invalid request or validation failed"
 *       401:
 *         description: "Missing or invalid internal authentication signature"
 *       409:
 *         description: "Business rule conflict"
 */

export const getProduct = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const merchantId = requiredQuery(req, "merchantId");
    const productId = String(req.params.productId || "").trim();
    if (!productId) {
      throw new HttpException(400, "productId param is required");
    }

    const product = await DrugstoreInternalService.getProduct(merchantId, productId);
    const data = await ProductCategoryService.attachCategoryHierarchy(product);

    res.status(200);
    res.response = {
      statusCode: 200,
      message: "Product retrieved successfully",
      data,
    };
    return next();
  } catch (error) {
    return next(error);
  }
};

export const getDistinctBrands = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const category = req.query.category ? String(req.query.category) : undefined;
    const categoryId = req.query.categoryId ? String(req.query.categoryId) : undefined;
    const merchantId = req.query.merchantId ? String(req.query.merchantId).trim() : undefined;
    const data = await DrugstoreInternalService.getDistinctBrands({ category, categoryId, merchantId });

    res.status(200);
    res.response = {
      statusCode: 200,
      message: "Brands retrieved successfully",
      data,
    };
    return next();
  } catch (error) {
    return next(error);
  }
};

export const getTopSellingProducts = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const limit = Math.max(1, Math.min(50, Number(req.query.limit || 20)));
    const result = await DrugstoreInternalService.getTopSellingProducts(limit);
    const data = {
      ...result,
      products: await ProductCategoryService.attachCategoryHierarchy(result.products),
    };

    res.status(200);
    res.response = {
      statusCode: 200,
      message: "Top selling products retrieved successfully",
      data,
    };
    return next();
  } catch (error) {
    return next(error);
  }
};

export const listCategories = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await DrugstoreInternalService.listCategories({
      parentId: req.query.parentId ? String(req.query.parentId) : undefined,
      search: req.query.search ? String(req.query.search) : undefined,
      includeChildren: req.query.includeChildren === "true",
    });

    res.status(200);
    res.response = {
      statusCode: 200,
      message: "Categories retrieved successfully",
      data,
    };
    return next();
  } catch (error) {
    return next(error);
  }
};

const parseActiveCarts = (value: unknown): Array<{ merchantId: string; itemCount: number; subtotal: number }> => {
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry) => entry && typeof entry.merchantId === "string")
      .map((entry) => ({
        merchantId: entry.merchantId,
        itemCount: Number(entry.itemCount || 0),
        subtotal: Number(entry.subtotal || 0),
      }));
  } catch (_error) {
    return [];
  }
};

export const listNearbyPharmacies = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const latitude = req.query.latitude !== undefined ? Number(req.query.latitude) : undefined;
    const longitude = req.query.longitude !== undefined ? Number(req.query.longitude) : undefined;

    const data = await DrugstoreInternalService.listNearbyPharmacies({
      latitude: Number.isFinite(latitude) ? latitude : undefined,
      longitude: Number.isFinite(longitude) ? longitude : undefined,
      search: req.query.search ? String(req.query.search) : undefined,
      page: Number(req.query.page || 1),
      limit: Number(req.query.limit || 20),
      // A caller can have one active cart per pharmacy simultaneously, so this is a list, JSON-encoded
      // by experience_1's DrugstoreMerchantClient which only carries flat query values otherwise.
      activeCarts: parseActiveCarts(req.query.activeCarts),
    });

    res.status(200);
    res.response = {
      statusCode: 200,
      message: "Nearby pharmacies retrieved successfully",
      data,
    };
    return next();
  } catch (error) {
    return next(error);
  }
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const getPharmacyProfile = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const merchantId = String(req.params.merchantId || "").trim();
    if (!merchantId) {
      throw new HttpException(400, "merchantId param is required");
    }
    // /pharmacies/nearby is registered ahead of this route, but its handler completes via next()
    // rather than ending the response, so Express keeps matching — a non-UUID merchantId here
    // means some other /pharmacies/* route's path segment fell through to this one.
    if (!UUID_PATTERN.test(merchantId)) {
      throw new HttpException(404, "Pharmacy not found");
    }

    const data = await DrugstoreInternalService.getPharmacyProfile(merchantId);

    res.status(200);
    res.response = {
      statusCode: 200,
      message: "Pharmacy profile retrieved successfully",
      data,
    };
    return next();
  } catch (error) {
    return next(error);
  }
};

export const getPharmacyReviews = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const merchantId = String(req.params.merchantId || "").trim();
    if (!merchantId) {
      throw new HttpException(400, "merchantId param is required");
    }
    if (!UUID_PATTERN.test(merchantId)) {
      throw new HttpException(404, "Pharmacy not found");
    }

    const data = await DrugstoreInternalService.getPharmacyReviews(
      merchantId,
      Number(req.query.page || 1),
      Number(req.query.limit || 20)
    );

    res.status(200);
    res.response = {
      statusCode: 200,
      message: "Pharmacy reviews retrieved successfully",
      data,
    };
    return next();
  } catch (error) {
    return next(error);
  }
};

export const createPharmacyReview = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const merchantId = String(req.params.merchantId || "").trim();
    if (!UUID_PATTERN.test(merchantId)) {
      throw new HttpException(404, "Pharmacy not found");
    }

    const orderId = String(req.body?.orderId || "").trim();
    const consumerId = String(req.body?.consumerId || "").trim();
    const consumerName = String(req.body?.consumerName || "").trim();
    const rating = Number(req.body?.rating);
    const comment = req.body?.comment === undefined || req.body?.comment === null ? null : String(req.body.comment);

    if (!orderId || !consumerId || !consumerName) {
      throw new HttpException(400, "orderId, consumerId and consumerName are required");
    }
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new HttpException(400, "rating must be a whole number from 1 to 5");
    }
    if (comment && comment.length > 1000) {
      throw new HttpException(400, "comment must be 1000 characters or fewer");
    }

    const data = await DrugstoreInternalService.createPharmacyReview(merchantId, {
      orderId,
      consumerId,
      consumerName,
      rating,
      comment,
    });

    res.status(201);
    res.response = {
      statusCode: 201,
      message: "Review submitted successfully",
      data,
    };
    return next();
  } catch (error) {
    return next(error);
  }
};

export const validateDiscount = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const merchantId = String(req.body?.merchantId || "").trim();
    const code = String(req.body?.code || "").trim().toUpperCase();
    const orderAmount = Number(req.body?.orderAmount || 0);
    const productIds = Array.isArray(req.body?.productIds) ? req.body.productIds : [];

    if (!merchantId || !code || !Array.isArray(productIds) || productIds.length === 0) {
      throw new HttpException(400, "merchantId, code and productIds are required");
    }

    const data = await DrugstoreInternalService.validateDiscount({
      merchantId,
      code,
      orderAmount,
      productIds,
    });

    res.status(200);
    res.response = {
      statusCode: 200,
      message: "Discount validated successfully",
      data,
    };
    return next();
  } catch (error) {
    return next(error);
  }
};

export const reflectOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await DrugstoreInternalService.reflectPaidOrder(req.body);

    res.status(200);
    res.response = {
      statusCode: 200,
      message: "Order reflection processed",
      data,
    };
    return next();
  } catch (error) {
    return next(error);
  }
};

/**
 * @swagger
 * /api/v1/merchant/internal/drugstore/orders/cancel:
 *   post:
 *     summary: Cancel an order the customer cancelled after paying (internal)
 *     description: >
 *       Called only by the customer service (internal signature). Cancels the pharmacy's copy of an order that is still
 *       pending, puts the stock back and gives the discount use back, in one transaction. Safe to repeat. Never reflected
 *       here gives found=false (nothing to cancel). Already cancelled gives alreadyCancelled=true. Picked up, in transit
 *       or delivered gives 409 and nothing changes.
 *     tags: [Drugstore Internal]
 *     security: [{ internalAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [sourceOrderId]
 *             properties:
 *               sourceOrderId: { type: string, format: uuid }
 *               reason: { type: string, nullable: true }
 *     responses:
 *       200:
 *         description: Cancelled, already cancelled, or not found here
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 data:
 *                   type: object
 *                   properties:
 *                     found: { type: boolean }
 *                     cancelled: { type: boolean }
 *                     alreadyCancelled: { type: boolean }
 *                     merchantOrderId: { type: string, nullable: true }
 *       400: { description: sourceOrderId missing or invalid, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       401: { description: Missing or invalid internal signature, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 *       409: { description: The pharmacy has already started on the order, content: { application/json: { schema: { $ref: '#/components/schemas/ErrorResponse' } } } }
 */
export const cancelOrderInternal = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await DrugstoreInternalService.cancelOrderForCustomer(req.body);
    res.status(200);
    res.response = { statusCode: 200, message: data.found ? "Order cancelled" : "Order not found at the pharmacy", data };
    return next();
  } catch (error) {
    return next(error);
  }
};
