import { DateTime, Settings } from "luxon";

/**
 * The ONLY place that converts between wall-clock times ("08:00 in Lagos") and instants. Everything stored or sent over the API is
 * a UTC instant (ISO-8601); availability is stored as local clock times plus the doctor's IANA timezone.
 */

export const DEFAULT_TIMEZONE = process.env.APPOINTMENT_TIMEZONE || "Africa/Lagos";

// A bad TZ must never silently shift every booking, so refuse it at start instead of falling back
Settings.throwOnInvalid = false;

export const isValidTimezone = (zone: string): boolean => DateTime.local().setZone(zone).isValid;

export const resolveTimezone = (zone?: string | null): string => (zone && isValidTimezone(zone) ? zone : DEFAULT_TIMEZONE);

/** "08:00" -> 480 minutes after midnight, or null when it is not a valid HH:mm on the 24 hour clock */
export const parseClock = (value: unknown): number | null => {
	if (typeof value !== "string") return null;
	const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
	if (!match) return null;
	return Number(match[1]) * 60 + Number(match[2]);
};

export const formatClock = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** "YYYY-MM-DD" that is a real calendar date, else null */
export const parseLocalDate = (value: unknown, zone: string): DateTime | null => {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
	const parsed = DateTime.fromISO(value, { zone });
	return parsed.isValid ? parsed.startOf("day") : null;
};

/** "YYYY-MM" -> first day of that month in the zone */
export const parseLocalMonth = (value: unknown, zone: string): DateTime | null => {
	if (typeof value !== "string" || !/^\d{4}-\d{2}$/.test(value)) return null;
	const parsed = DateTime.fromISO(`${value}-01`, { zone });
	return parsed.isValid ? parsed.startOf("month") : null;
};

/** Strict ISO-8601 instant WITH an offset or Z. A string with no offset is refused: it would depend on the server's clock. */
export const parseInstant = (value: unknown): Date | null => {
	if (typeof value !== "string") return null;
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(value)) return null;
	const parsed = DateTime.fromISO(value, { setZone: true });
	return parsed.isValid ? parsed.toUTC().toJSDate() : null;
};

/** The instant at which a local date + minutes-after-midnight occurs. DST gaps/overlaps resolve the way luxon documents (forward). */
export const localToInstant = (localDate: DateTime, minutes: number): Date => localDate.startOf("day").plus({ minutes }).toUTC().toJSDate();

export const toLocal = (instant: Date, zone: string): DateTime => DateTime.fromJSDate(instant, { zone });

export const localDateKey = (instant: Date, zone: string): string => toLocal(instant, zone).toFormat("yyyy-LL-dd");

/** 0 = Sunday ... 6 = Saturday (what the Figma calendar header uses: SUN first) */
export const weekdayOf = (localDate: DateTime): number => localDate.weekday % 7;

/** "10am - 5pm" style label used on consultant cards */
export const formatHourLabel = (minutes: number): string => {
	const hour24 = Math.floor(minutes / 60);
	const mins = minutes % 60;
	const suffix = hour24 >= 12 ? "pm" : "am";
	const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
	return mins === 0 ? `${hour12}${suffix}` : `${hour12}:${String(mins).padStart(2, "0")}${suffix}`;
};

export const addMinutes = (instant: Date, minutes: number): Date => new Date(instant.getTime() + minutes * 60_000);
