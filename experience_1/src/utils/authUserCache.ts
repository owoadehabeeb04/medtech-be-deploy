import { Sequelize } from "sequelize-typescript";
import { User } from "../modules/users/User.model";

/**
 * Loading the signed-in user (account, profile, doctor profile, histories, permissions) is the slowest part of almost every request,
 * and a phone fires several requests at once when a screen opens. This keeps the loaded user for a few seconds and lets requests that
 * arrive together share one load. The session itself is still checked in the database on every request, so signing out takes effect at
 * once. A write to any table that makes up the user clears it, so edits show up on the next call (other servers catch up within the time limit).
 */
const TTL_MS = (() => {
	const raw = process.env.AUTH_USER_CACHE_MS;
	const value = raw === undefined || raw === "" ? 15_000 : Number(raw);
	return Number.isFinite(value) && value >= 0 ? value : 15_000;
})();
const MAX_ENTRIES = 2000;

type Plain = Record<string, any>;
const store = new Map<number, { at: number; value: Plain }>();
const loading = new Map<number, Promise<Plain | null>>();
let generation = 0; // bumps on every clear, so a load that started before a write is never stored

const fresh = (user: Plain): Plain => structuredClone(user);

const load = async (id: number): Promise<Plain | null> => {
	const user = await User.findById(id);
	return user ? (user.get({ plain: true }) as unknown as Plain) : null;
};

/** The plain user for this id, or null if there is none. Always a private copy, so a request can change it freely. */
export const loadAuthUser = async (id: number): Promise<Plain | null> => {
	if (TTL_MS === 0) return load(id);
	const hit = store.get(id);
	if (hit && Date.now() - hit.at < TTL_MS) return fresh(hit.value);

	let pending = loading.get(id);
	if (!pending) {
		const startedIn = generation;
		pending = load(id)
			.then((value) => {
				if (value && startedIn === generation) {
					if (store.size >= MAX_ENTRIES) store.delete(store.keys().next().value as number);
					store.set(id, { at: Date.now(), value });
				}
				return value;
			})
			.finally(() => loading.delete(id));
		loading.set(id, pending);
	}
	const value = await pending;
	return value ? fresh(value) : null;
};

/** Forget one user, or everyone when no id is given. */
export const forgetAuthUser = (id?: number): void => {
	generation += 1;
	if (id === undefined) {
		store.clear();
		loading.clear();
	} else {
		store.delete(id);
		loading.delete(id);
	}
};

const TABLES = new Set(["users", "user_types", "user_type_permissions", "permissions", "user_profiles", "doctor_profiles", "educational_histories", "work_histories", "user_specialities"]);
const ownerOf = (instance: any): number | undefined => {
	const id = Number(instance?.userId ?? (instance?.constructor?.tableName === "users" ? instance?.id : undefined));
	return Number.isInteger(id) && id > 0 ? id : undefined;
};

let installed = false;
/** Clear the cached user whenever any part of it is written. Call once after the models are registered. */
export const installAuthUserCacheHooks = (sequelize: Sequelize): void => {
	if (installed) return;
	installed = true;
	const tableOf = (model: any): string => (typeof model?.getTableName === "function" ? String(model.getTableName()) : "");
	const one = (instance: any) => {
		if (!TABLES.has(tableOf(instance?.constructor))) return;
		forgetAuthUser(ownerOf(instance));
	};
	const many = (options: any) => {
		if (TABLES.has(tableOf(options?.model))) forgetAuthUser();
	};
	sequelize.addHook("afterSave", one);
	sequelize.addHook("afterDestroy", one);
	sequelize.addHook("afterBulkUpdate", many);
	sequelize.addHook("afterBulkDestroy", many);
	sequelize.addHook("afterBulkCreate", (instances: any[]) => {
		if (instances?.[0]) one(instances[0]);
	});
};
