import { QueryTypes } from "sequelize";
import { ApiResponse } from "../../utils/common.dto";
import { cached } from "../../utils/cache";
import { AppointmentBookingService } from "../appointment/AppointmentBooking.service";
import { CONSULTATION_CATEGORIES } from "../consultants/ConsultationCategories";
import { cardOf } from "../consultants/Consultants.service";
import { HealthPackagesService } from "../health_packages/HealthPackages.service";
import { User } from "../users/User.model";

const db = () => User.sequelize!;

/** The parts of the home screen that are the same for everyone: worked out once a minute, not once per patient per visit. */
const sharedSections = () =>
	cached("home:shared", 60, async () => {
		const names = new Map(CONSULTATION_CATEGORIES.map((item) => [item.key, item.name]));
		const categoryRows = (await db().query(
			`SELECT t.key, count(*)::int AS n,
			        (array_agg(d.profile_image ORDER BY d.rating_avg DESC, d.doctor_id) FILTER (WHERE d.profile_image IS NOT NULL))[1:3] AS avatars
			   FROM doctor_directory d, unnest(d.consultation_type_keys) AS t(key)
			  WHERE d.is_listed GROUP BY t.key ORDER BY n DESC, t.key LIMIT 12`,
			{ type: QueryTypes.SELECT }
		)) as Array<{ key: string; n: number; avatars: string[] | null }>;
		const categories = categoryRows.filter((row) => names.has(row.key)).slice(0, 6).map((row) => ({ key: row.key, name: names.get(row.key), consultantCount: row.n, avatars: row.avatars || [] }));

		const top = (await db().query(
			`SELECT d.doctor_id, d.display_name, d.profile_image, d.speciality_label, d.rate_kobo, d.rating_avg, d.review_count, d.open_minute, d.close_minute
			   FROM doctor_directory d WHERE d.is_listed ORDER BY d.rating_avg DESC, d.review_count DESC, d.doctor_id LIMIT 10`,
			{ type: QueryTypes.SELECT }
		)) as any[];

		const packages = await HealthPackagesService.list({ limit: 10 });
		return { categories, topConsultants: top.map((row) => cardOf({ ...row, is_favorite: false })), healthPackages: packages.status ? packages.data.items : [] };
	});

export class HomeService {
	static async get(userId: number): Promise<ApiResponse> {
		const [user, upcoming, shared] = await Promise.all([
			User.findByPk(userId, { attributes: ["id", "firstName", "lastName"] }),
			AppointmentBookingService.listMine(userId, { tab: "upcoming", limit: 3 }),
			sharedSections(),
		]);

		// Only the heart is personal
		const ids = shared.topConsultants.map((item: any) => item.doctorId);
		const favorites = ids.length
			? ((await db().query(`SELECT doctor_id FROM consumer_favorite_doctors WHERE user_id = :userId AND doctor_id IN (:ids)`, { replacements: { userId, ids }, type: QueryTypes.SELECT })) as Array<{ doctor_id: number }>)
			: [];
		const favoriteSet = new Set(favorites.map((row) => Number(row.doctor_id)));

		return {
			status: true,
			code: 200,
			message: "Home retrieved successfully",
			data: {
				greetingName: user?.firstName ? user.firstName.charAt(0).toUpperCase() + user.firstName.slice(1) : null,
				upcomingAppointments: upcoming.status ? upcoming.data.items : [],
				categories: shared.categories,
				topConsultants: shared.topConsultants.map((item: any) => ({ ...item, isFavorite: favoriteSet.has(item.doctorId) })),
				healthPackages: shared.healthPackages,
				// Hospitals and clinics are not part of the app yet
				facilities: [],
			},
		};
	}
}
