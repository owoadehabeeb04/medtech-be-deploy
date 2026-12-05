/**
 * How the rest of the code talks to connected phones without knowing about sockets. The gateway installs the real publisher when the server
 * starts; until then (tests, jobs, a server with no sockets) publishing is a harmless no-op, because everything is saved first and the app
 * catches up from the database after it reconnects.
 */
type Publisher = (userId: number, event: string, payload: unknown) => void;

let publisher: Publisher = () => undefined;

export const setRealtimePublisher = (next: Publisher) => {
	publisher = next;
};

export const publishToUser = (userId: number, event: string, payload: unknown): void => {
	try {
		publisher(userId, event, payload);
	} catch (error) {
		console.error("[Realtime] could not publish:", (error as Error).message);
	}
};
