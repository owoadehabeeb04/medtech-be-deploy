import { QueryTypes } from "sequelize";
import { Conversation } from "../messaging/Conversation.model";
import { escapeLike } from "../finances/Finances.service";
import { DrugstoreService } from "../drugstore/Drugstore.service";

const db = () => Conversation.sequelize!;
const PER_GROUP = 5;
const PRODUCT_TIMEOUT_MS = 3000;
const LIVE = ["pending", "confirmed", "in_progress", "completed"];

/** Never lets the pharmacy service's trouble break the whole search: that group just comes back empty and flagged. */
const withTimeout = <T>(work: Promise<T>, ms: number): Promise<T> =>
	new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("timed out")), ms);
		work.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
	});

export class DoctorSearchService {
	/**
	 * The Home search bar: one box, three groups (this doctor's patients, this doctor's appointments, drugstore products). Patients and
	 * appointments are strictly the signed-in doctor's own, never anyone else's.
	 */
	static async search(doctorId: number, q: string) {
		const like = `%${escapeLike(q)}%`;
		const run = (sql: string) => db().query(sql, { replacements: { doctorId, like, live: LIVE, limit: PER_GROUP }, type: QueryTypes.SELECT }) as Promise<any[]>;

		const [patients, appointments, products] = await Promise.all([
			run(`SELECT a.appointment_booked_by AS booker_id, min(a.patient_name) AS name, count(*)::int AS appointments, max(a.schedule_date) AS last_at,
			            max(coalesce(nullif(up.profile_image, ''), nullif(u.profile_picture, ''))) FILTER (WHERE a.patient_kind = 'self') AS image,
			            (SELECT c.id FROM conversations c WHERE c.doctor_id = :doctorId AND c.patient_id = a.appointment_booked_by) AS conversation_id
			       FROM appointments a
			       LEFT JOIN users u ON u.id = a.appointment_booked_by
			       LEFT JOIN user_profiles up ON up.user_id = a.appointment_booked_by
			      WHERE a.medic_id = :doctorId AND a.status IN (:live) AND a.patient_name ILIKE :like
			      GROUP BY a.appointment_booked_by, lower(a.patient_name)
			      ORDER BY max(a.schedule_date) DESC LIMIT :limit`),
			run(`SELECT a.id, a.booking_code, a.patient_name, a.status, a.schedule_date, coalesce(ct.name, a.consultation_type) AS type_name
			       FROM appointments a LEFT JOIN consultation_types ct ON ct.key = a.consultation_type
			      WHERE a.medic_id = :doctorId AND a.status IN (:live) AND (a.patient_name ILIKE :like OR a.booking_code ILIKE :like)
			      ORDER BY a.schedule_date DESC, a.id DESC LIMIT :limit`),
			withTimeout(DrugstoreService.getCatalogProducts({ search: q, limit: PER_GROUP, page: 1 } as any), PRODUCT_TIMEOUT_MS)
				.then((res: any) => ({
					unavailable: false,
					items: ((res?.data?.products as any[]) || []).filter((p) => p.isActive !== false).slice(0, PER_GROUP).map((p) => ({
						id: p.id,
						merchantId: p.merchantId,
						name: p.name,
						brand: p.brand || null,
						price: p.price,
						image: (p.images || []).find((i: any) => i.isMain)?.url || (p.images || [])[0]?.url || null,
						inStock: Number(p.inventory) > 0,
						requiresPrescription: !!p.requiresPrescription,
					})),
				}))
				.catch((error) => {
					console.error("[DoctorSearch] product search unavailable:", (error as Error).message);
					return { unavailable: true, items: [] as any[] };
				}),
		]);

		return {
			status: true,
			code: 200,
			message: "Search results retrieved successfully",
			data: {
				query: q,
				patients: patients.map((p) => ({ name: p.name, image: p.image || null, appointments: Number(p.appointments), lastAppointmentAt: new Date(p.last_at).toISOString(), conversationId: p.conversation_id || null })),
				appointments: appointments.map((a) => ({ id: Number(a.id), bookingCode: a.booking_code, patientName: a.patient_name, status: a.status, startsAt: new Date(a.schedule_date).toISOString(), consultationType: a.type_name })),
				products,
			},
		};
	}
}
