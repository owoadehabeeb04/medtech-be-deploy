import { Sequelize } from "sequelize-typescript";
import { QueryTypes } from "sequelize";
import { ApiResponse } from "../../utils/common.dto";
import { cached } from "../../utils/cache";
import { User } from "../users/User.model";
import { formatHourLabel } from "../appointment/appointment-time";
import { CONSULTATION_CATEGORIES } from "./ConsultationCategories";

const db = (): Sequelize => User.sequelize as Sequelize;
const fail = (code: number, message: string, data?: any): ApiResponse => ({ status: false, code, message, data });

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

// ---------------------------------------------------------------------------------------------------------------- keyset paging

export type Direction = "ASC" | "DESC";
export interface SortColumn {
	/** column as written in SQL, e.g. "d.rating_avg" */
	column: string;
	direction: Direction;
	/** how to cast the bound cursor value */
	cast: "numeric" | "int" | "timestamptz" | "uuid";
	/** key name in the row returned by the query (to build the next cursor) */
	rowKey: string;
}

export const encodeCursor = (values: Array<string | number>): string => Buffer.from(JSON.stringify(values)).toString("base64url");

/** null when the cursor is not one we produced (tampered, truncated, or from another sort) */
export const decodeCursor = (cursor: unknown, sort: SortColumn[]): Array<string | number> | null => {
	if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > 400) return null;
	try {
		const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
		if (!Array.isArray(parsed) || parsed.length !== sort.length) return null;
		for (let index = 0; index < sort.length; index += 1) {
			const value = parsed[index];
			if (sort[index].cast === "int") {
				if (!Number.isInteger(value)) return null;
			} else if (typeof value !== "string" || value.length > 64 || !/^[0-9A-Za-z:.+\-\s]+$/.test(value)) {
				return null;
			}
		}
		return parsed;
	} catch (_) {
		return null;
	}
};

/** (a < v1) OR (a = v1 AND b < v2) OR ... : "everything after this row" for a multi-column order, with bound values. */
export const keysetPredicate = (sort: SortColumn[], values: Array<string | number>, replacements: Record<string, unknown>): string => {
	const parts: string[] = [];
	for (let index = 0; index < sort.length; index += 1) {
		const equals: string[] = [];
		for (let before = 0; before < index; before += 1) equals.push(`${sort[before].column} = :k${before}::${sort[before].cast}`);
		const operator = sort[index].direction === "ASC" ? ">" : "<";
		parts.push(`(${[...equals, `${sort[index].column} ${operator} :k${index}::${sort[index].cast}`].join(" AND ")})`);
	}
	values.forEach((value, index) => (replacements[`k${index}`] = value));
	return `(${parts.join(" OR ")})`;
};

export const orderBy = (sort: SortColumn[]): string => sort.map((item) => `${item.column} ${item.direction}`).join(", ");

export const clampLimit = (value: unknown): number => {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_LIMIT;
	return Math.min(Math.floor(parsed), MAX_LIMIT);
};

// ---------------------------------------------------------------------------------------------------------------- consultant list

const CONSULTANT_SORTS: Record<string, SortColumn[]> = {
	default: [
		{ column: "d.rating_avg", direction: "DESC", cast: "numeric", rowKey: "rating_avg" },
		{ column: "d.review_count", direction: "DESC", cast: "int", rowKey: "review_count" },
		{ column: "d.doctor_id", direction: "ASC", cast: "int", rowKey: "doctor_id" },
	],
	rating_desc: [
		{ column: "d.rating_avg", direction: "DESC", cast: "numeric", rowKey: "rating_avg" },
		{ column: "d.doctor_id", direction: "ASC", cast: "int", rowKey: "doctor_id" },
	],
	rating_asc: [
		{ column: "d.rating_avg", direction: "ASC", cast: "numeric", rowKey: "rating_avg" },
		{ column: "d.doctor_id", direction: "ASC", cast: "int", rowKey: "doctor_id" },
	],
	price_desc: [
		{ column: "d.rate_kobo", direction: "DESC", cast: "int", rowKey: "rate_kobo" },
		{ column: "d.doctor_id", direction: "ASC", cast: "int", rowKey: "doctor_id" },
	],
	price_asc: [
		{ column: "d.rate_kobo", direction: "ASC", cast: "int", rowKey: "rate_kobo" },
		{ column: "d.doctor_id", direction: "ASC", cast: "int", rowKey: "doctor_id" },
	],
};

const REVIEW_SORTS: Record<string, SortColumn[]> = {
	newest: [
		{ column: "r.created_at", direction: "DESC", cast: "timestamptz", rowKey: "created_at_raw" },
		{ column: "r.id", direction: "DESC", cast: "int", rowKey: "id" },
	],
	oldest: [
		{ column: "r.created_at", direction: "ASC", cast: "timestamptz", rowKey: "created_at_raw" },
		{ column: "r.id", direction: "ASC", cast: "int", rowKey: "id" },
	],
	rating_desc: [
		{ column: "r.rating", direction: "DESC", cast: "int", rowKey: "rating" },
		{ column: "r.created_at", direction: "DESC", cast: "timestamptz", rowKey: "created_at_raw" },
		{ column: "r.id", direction: "DESC", cast: "int", rowKey: "id" },
	],
	rating_asc: [
		{ column: "r.rating", direction: "ASC", cast: "int", rowKey: "rating" },
		{ column: "r.created_at", direction: "ASC", cast: "timestamptz", rowKey: "created_at_raw" },
		{ column: "r.id", direction: "ASC", cast: "int", rowKey: "id" },
	],
};

const likePattern = (text: string): string => `%${text.toLowerCase().replace(/[\\%_]/g, (match) => `\\${match}`)}%`;

const hoursLabel = (open: number | null, close: number | null): string | null => (open === null || close === null ? null : `${formatHourLabel(open)} - ${formatHourLabel(close % 1440 === 0 && close > 0 ? 1440 : close)}`);

export const cardOf = (row: any) => ({
	doctorId: Number(row.doctor_id),
	name: row.display_name,
	speciality: row.speciality_label,
	profileImage: row.profile_image,
	rating: Number(row.rating_avg),
	reviewCount: Number(row.review_count),
	workingHours: hoursLabel(row.open_minute === null ? null : Number(row.open_minute), row.close_minute === null ? null : Number(row.close_minute)),
	rateKobo: Number(row.rate_kobo),
	isFavorite: Boolean(row.is_favorite),
});

export class ConsultantsService {
	static async categories(): Promise<ApiResponse> {
		const counts = await cached("consultants:category-counts", 60, async () => {
			const rows = (await db().query(
				`SELECT t AS key, count(*)::int AS n FROM doctor_directory d, unnest(d.consultation_type_keys) AS t WHERE d.is_listed GROUP BY t`,
				{ type: QueryTypes.SELECT }
			)) as Array<{ key: string; n: number }>;
			return Object.fromEntries(rows.map((row) => [row.key, row.n]));
		});
		return {
			status: true,
			code: 200,
			message: "Consultation types retrieved successfully",
			data: CONSULTATION_CATEGORIES.map((item) => ({ key: item.key, name: item.name, consultantCount: counts[item.key] || 0 })),
		};
	}

	static async list(userId: number, query: Record<string, any>): Promise<ApiResponse> {
		const sortName = typeof query.sort === "string" && query.sort ? query.sort : "default";
		const sort = CONSULTANT_SORTS[sortName];
		if (!sort) return fail(400, `sort must be one of: ${Object.keys(CONSULTANT_SORTS).join(", ")}`);

		const limit = clampLimit(query.limit);
		const replacements: Record<string, unknown> = { userId, limit: limit + 1 };
		const where: string[] = ["d.is_listed"];

		let type: string | null = null;
		if (query.type !== undefined && query.type !== "") {
			if (typeof query.type !== "string" || !/^[a-z0-9-]{1,60}$/.test(query.type)) return fail(400, "type is not a valid consultation type key");
			type = query.type;
			where.push("d.consultation_type_keys @> ARRAY[:type]::text[]");
			replacements.type = type;
		}

		let search: string | null = null;
		if (query.q !== undefined && String(query.q).trim() !== "") {
			search = String(query.q).trim();
			if (search.length < 2) return fail(400, "q must be at least 2 characters");
			if (search.length > 60) return fail(400, "q must be at most 60 characters");
			where.push("lower(d.display_name) LIKE :q");
			replacements.q = likePattern(search);
		}

		// Total uses the same filters but not the cursor, and is shared by everyone for a minute
		const totalSql = `SELECT count(*)::int AS n FROM doctor_directory d WHERE ${where.join(" AND ")}`;
		const totalReplacements = { ...replacements };

		if (query.cursor !== undefined && query.cursor !== "") {
			const values = decodeCursor(query.cursor, sort);
			if (!values) return fail(400, "cursor is not valid for this list and sort");
			where.push(keysetPredicate(sort, values, replacements));
		}

		const rows = (await db().query(
			`SELECT d.doctor_id, d.display_name, d.profile_image, d.speciality_label, d.rate_kobo, d.rating_avg, d.review_count, d.open_minute, d.close_minute,
			        EXISTS (SELECT 1 FROM consumer_favorite_doctors f WHERE f.user_id = :userId AND f.doctor_id = d.doctor_id) AS is_favorite
			   FROM doctor_directory d
			  WHERE ${where.join(" AND ")}
			  ORDER BY ${orderBy(sort)}
			  LIMIT :limit`,
			{ replacements, type: QueryTypes.SELECT }
		)) as any[];

		const countTotal = async () => ((await db().query(totalSql, { replacements: totalReplacements, type: QueryTypes.SELECT })) as Array<{ n: number }>)[0].n;
		// Only the fixed filters are cached: free-text searches are all different, and caching them would just fill Redis
		const total = search ? await countTotal() : await cached(`consultants:total:${type || "-"}`, 60, countTotal);

		const hasMore = rows.length > limit;
		const page = hasMore ? rows.slice(0, limit) : rows;
		const last = page[page.length - 1];
		return {
			status: true,
			code: 200,
			message: "Consultants retrieved successfully",
			data: {
				items: page.map(cardOf),
				nextCursor: hasMore && last ? encodeCursor(sort.map((item) => (item.cast === "int" ? Number(last[item.rowKey]) : String(last[item.rowKey])))) : null,
				total,
			},
		};
	}

	static async detail(userId: number, doctorId: number): Promise<ApiResponse> {
		if (!Number.isInteger(doctorId) || doctorId <= 0) return fail(404, "We could not find that consultant. They may no longer be taking bookings.", { code: "CONSULTANT_NOT_FOUND" });
		const [row] = (await db().query(
			`SELECT d.*, p.bio, p.city, p.state, p.address_line1, p.address_line2,
			        EXISTS (SELECT 1 FROM consumer_favorite_doctors f WHERE f.user_id = :userId AND f.doctor_id = d.doctor_id) AS is_favorite
			   FROM doctor_directory d
			   LEFT JOIN doctor_profiles p ON p.user_id = d.doctor_id
			  WHERE d.doctor_id = :doctorId AND d.is_listed`,
			{ replacements: { userId, doctorId }, type: QueryTypes.SELECT }
		)) as any[];
		if (!row) return fail(404, "We could not find that consultant. They may no longer be taking bookings.", { code: "CONSULTANT_NOT_FOUND" });

		const packages = (await db().query(
			`SELECT id, title, price_kobo, cover_image_url FROM doctor_health_packages
			  WHERE doctor_id = :doctorId AND is_active = true AND deleted_at IS NULL
			  ORDER BY created_at DESC, id DESC LIMIT 3`,
			{ replacements: { doctorId }, type: QueryTypes.SELECT }
		)) as any[];

		return {
			status: true,
			code: 200,
			message: "Consultant retrieved successfully",
			data: {
				...cardOf(row),
				yearsOfExperience: Number(row.years_of_experience),
				patientsCount: Number(row.patients_count),
				about: row.bio,
				location: { addressLine1: row.address_line1, addressLine2: row.address_line2, city: row.city, state: row.state },
				consultationTypes: row.consultation_type_keys,
				healthPackages: packages.map((item) => ({ id: item.id, title: item.title, priceKobo: Number(item.price_kobo), coverImageUrl: item.cover_image_url })),
			},
		};
	}

	// ------------------------------------------------------------------------------------------------------------ reviews

	static async reviews(userId: number, doctorId: number, query: Record<string, any>): Promise<ApiResponse> {
		if (!Number.isInteger(doctorId) || doctorId <= 0) return fail(404, "We could not find that consultant. They may no longer be taking bookings.", { code: "CONSULTANT_NOT_FOUND" });
		const sortName = typeof query.sort === "string" && query.sort ? query.sort : "newest";
		const sort = REVIEW_SORTS[sortName];
		if (!sort) return fail(400, `sort must be one of: ${Object.keys(REVIEW_SORTS).join(", ")}`);
		const limit = clampLimit(query.limit);

		const replacements: Record<string, unknown> = { userId, doctorId, limit: limit + 1 };
		const where = ["r.doctor_id = :doctorId"];
		if (query.cursor !== undefined && query.cursor !== "") {
			const values = decodeCursor(query.cursor, sort);
			if (!values) return fail(400, "cursor is not valid for this list and sort");
			where.push(keysetPredicate(sort, values, replacements));
		}

		const rows = (await db().query(
			`SELECT r.id, r.rating, r.comment, r.reviewer_display_name, r.reviewer_avatar_url, r.created_at, r.created_at::text AS created_at_raw, r.helpful_count,
			        EXISTS (SELECT 1 FROM doctor_review_votes v WHERE v.review_id = r.id AND v.user_id = :userId) AS i_voted
			   FROM doctor_reviews r
			  WHERE ${where.join(" AND ")}
			  ORDER BY ${orderBy(sort)}
			  LIMIT :limit`,
			{ replacements, type: QueryTypes.SELECT }
		)) as any[];

		const [summary] = (await db().query(`SELECT average_rating, total_reviews FROM doctor_review_stats WHERE doctor_id = :doctorId`, {
			replacements: { doctorId },
			type: QueryTypes.SELECT,
		})) as any[];

		const hasMore = rows.length > limit;
		const page = hasMore ? rows.slice(0, limit) : rows;
		const last = page[page.length - 1];
		return {
			status: true,
			code: 200,
			message: "Reviews retrieved successfully",
			data: {
				summary: { averageRating: Number(summary?.average_rating ?? 0), totalReviews: Number(summary?.total_reviews ?? 0) },
				items: page.map((row) => ({
					id: Number(row.id),
					reviewerName: row.reviewer_display_name,
					reviewerAvatarUrl: row.reviewer_avatar_url,
					rating: Number(row.rating),
					comment: row.comment,
					createdAt: new Date(row.created_at).toISOString(),
					helpfulCount: Number(row.helpful_count),
					iFoundHelpful: Boolean(row.i_voted),
				})),
				nextCursor: hasMore && last ? encodeCursor(sort.map((item) => (item.cast === "int" ? Number(last[item.rowKey]) : String(last[item.rowKey])))) : null,
			},
		};
	}

	/** Mark helpful / remove the mark. Both are safe to repeat: the unique index decides, and the counter only moves when a row really changed. */
	static async setHelpful(userId: number, reviewId: number, helpful: boolean): Promise<ApiResponse> {
		if (!Number.isInteger(reviewId) || reviewId <= 0) return fail(404, "We could not find that review.");
		return db().transaction(async (transaction) => {
			const [review] = (await db().query(`SELECT id, patient_id FROM doctor_reviews WHERE id = :reviewId FOR UPDATE`, {
				replacements: { reviewId },
				type: QueryTypes.SELECT,
				transaction,
			})) as any[];
			if (!review) return fail(404, "We could not find that review.");
			if (Number(review.patient_id) === userId) return fail(400, "You cannot mark your own review as helpful");

			// RETURNING tells us whether a row really changed, so a repeat or a race never moves the counter twice
			let changed = false;
			if (helpful) {
				const inserted = (await db().query(
					`INSERT INTO doctor_review_votes (review_id, user_id, created_at) VALUES (:reviewId, :userId, now()) ON CONFLICT (review_id, user_id) DO NOTHING RETURNING id`,
					{ replacements: { reviewId, userId }, type: QueryTypes.SELECT, transaction }
				)) as any[];
				changed = inserted.length > 0;
			} else {
				const removed = (await db().query(`DELETE FROM doctor_review_votes WHERE review_id = :reviewId AND user_id = :userId RETURNING id`, {
					replacements: { reviewId, userId },
					type: QueryTypes.SELECT,
					transaction,
				})) as any[];
				changed = removed.length > 0;
			}
			if (changed) {
				await db().query(`UPDATE doctor_reviews SET helpful_count = GREATEST(helpful_count + :delta, 0) WHERE id = :reviewId`, {
					replacements: { delta: helpful ? 1 : -1, reviewId },
					transaction,
				});
			}
			const [after] = (await db().query(`SELECT helpful_count FROM doctor_reviews WHERE id = :reviewId`, { replacements: { reviewId }, type: QueryTypes.SELECT, transaction })) as any[];
			return { status: true, code: 200, message: helpful ? "Marked as helpful" : "Helpful mark removed", data: { reviewId, iFoundHelpful: helpful, helpfulCount: Number(after.helpful_count) } };
		});
	}

	// ------------------------------------------------------------------------------------------------------------ favourites

	static async setFavorite(userId: number, doctorId: number, favorite: boolean): Promise<ApiResponse> {
		if (!Number.isInteger(doctorId) || doctorId <= 0) return fail(404, "We could not find that consultant. They may no longer be taking bookings.", { code: "CONSULTANT_NOT_FOUND" });
		if (favorite) {
			const [exists] = (await db().query(`SELECT 1 AS ok FROM doctor_directory WHERE doctor_id = :doctorId AND is_listed`, { replacements: { doctorId }, type: QueryTypes.SELECT })) as any[];
			if (!exists) return fail(404, "We could not find that consultant. They may no longer be taking bookings.", { code: "CONSULTANT_NOT_FOUND" });
			await db().query(`INSERT INTO consumer_favorite_doctors (user_id, doctor_id, created_at) VALUES (:userId, :doctorId, now()) ON CONFLICT (user_id, doctor_id) DO NOTHING`, {
				replacements: { userId, doctorId },
			});
		} else {
			// Removing needs no check: a doctor who has since been unlisted can still be un-favourited
			await db().query(`DELETE FROM consumer_favorite_doctors WHERE user_id = :userId AND doctor_id = :doctorId`, { replacements: { userId, doctorId } });
		}
		return { status: true, code: 200, message: favorite ? "Added to favourites" : "Removed from favourites", data: { doctorId, isFavorite: favorite } };
	}

	static async listFavorites(userId: number, query: Record<string, any>): Promise<ApiResponse> {
		const sort: SortColumn[] = [
			{ column: "f.created_at", direction: "DESC", cast: "timestamptz", rowKey: "fav_created_raw" },
			{ column: "f.id", direction: "DESC", cast: "int", rowKey: "fav_id" },
		];
		const limit = clampLimit(query.limit);
		const replacements: Record<string, unknown> = { userId, limit: limit + 1 };
		const where = ["f.user_id = :userId", "d.is_listed"];
		if (query.cursor !== undefined && query.cursor !== "") {
			const values = decodeCursor(query.cursor, sort);
			if (!values) return fail(400, "cursor is not valid for this list");
			where.push(keysetPredicate(sort, values, replacements));
		}
		const rows = (await db().query(
			`SELECT d.doctor_id, d.display_name, d.profile_image, d.speciality_label, d.rate_kobo, d.rating_avg, d.review_count, d.open_minute, d.close_minute,
			        true AS is_favorite, f.id AS fav_id, f.created_at::text AS fav_created_raw
			   FROM consumer_favorite_doctors f
			   JOIN doctor_directory d ON d.doctor_id = f.doctor_id
			  WHERE ${where.join(" AND ")}
			  ORDER BY ${orderBy(sort)}
			  LIMIT :limit`,
			{ replacements, type: QueryTypes.SELECT }
		)) as any[];
		const hasMore = rows.length > limit;
		const page = hasMore ? rows.slice(0, limit) : rows;
		const last = page[page.length - 1];
		return {
			status: true,
			code: 200,
			message: "Favourites retrieved successfully",
			data: { items: page.map(cardOf), nextCursor: hasMore && last ? encodeCursor(sort.map((item) => (item.cast === "int" ? Number(last[item.rowKey]) : String(last[item.rowKey])))) : null },
		};
	}
}
