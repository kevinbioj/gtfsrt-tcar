import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { VEHICLE_TIMELINE_DAY_START } from "../config.js";

const TIME_ZONE = "Europe/Paris";

/** Le schéma, dans l'ordre où il s'applique : `PRAGMA user_version` retient où l'on en est. */
const MIGRATIONS: readonly string[] = [
	`
	-- Une position publiée d'un véhicule, et ce qu'on publiait alors de lui. Les coordonnées en
	-- micro-degrés (une dizaine de centimètres) : un entier tient en quatre octets, un réel en huit.
	CREATE TABLE positions (
		-- Préfixé par le réseau, « TCAR:6232 » : deux réseaux relayés peuvent avoir le même numéro de parc.
		vehicle_id        TEXT    NOT NULL,
		-- Le relevé, en secondes epoch.
		recorded_at       INTEGER NOT NULL,
		-- L'instant de la position selon la source ; NULL : elle n'en donnait pas.
		position_at       INTEGER,
		latitude          INTEGER NOT NULL,
		longitude         INTEGER NOT NULL,
		bearing           INTEGER,
		-- La girouette publiée, celle d'un haut-le-pied surtout (« Dépôt »).
		label             TEXT,
		-- La course publiée ; tout est NULL pour un véhicule publié sans course.
		route_id          TEXT,
		direction_id      INTEGER,
		trip_id           TEXT,
		-- AAAAMMJJ, la journée de service de la course.
		service_date      TEXT,
		-- La voiture (block_id) que le GTFS donne à la course.
		block_id          TEXT,
		-- Le quai où on le situe, son rang, et VehicleStopStatus (0 approche, 1 à quai, 2 en route).
		stop_id           TEXT,
		stop_sequence     INTEGER,
		stop_status       INTEGER,
		-- L'arrêt de référence : celui où il est à quai, sinon le dernier qu'il a laissé derrière lui.
		reference_stop_id TEXT,
		-- L'horaire théorique de l'arrêt de référence, en secondes epoch.
		scheduled_at      INTEGER,
		-- L'écart à l'horaire publié, en secondes : positif en retard, négatif en avance.
		delay             INTEGER,
		PRIMARY KEY (vehicle_id, recorded_at)
	) STRICT, WITHOUT ROWID;

	-- Les véhicules vus chaque journée d'exploitation, de quand à quand : la liste s'en lit sans parcourir
	-- les positions, et le parcours d'un véhicule y trouve ses bornes.
	CREATE TABLE vehicle_days (
		-- AAAA-MM-JJ : la journée d'exploitation (cf. VEHICLE_TIMELINE_DAY_START).
		day        TEXT    NOT NULL,
		vehicle_id TEXT    NOT NULL,
		first_at   INTEGER NOT NULL,
		last_at    INTEGER NOT NULL,
		positions  INTEGER NOT NULL,
		PRIMARY KEY (day, vehicle_id)
	) STRICT, WITHOUT ROWID;

	-- Les lignes sur lesquelles un véhicule a été publié dans la journée.
	CREATE TABLE vehicle_day_routes (
		day        TEXT NOT NULL,
		vehicle_id TEXT NOT NULL,
		route_id   TEXT NOT NULL,
		PRIMARY KEY (day, vehicle_id, route_id)
	) STRICT, WITHOUT ROWID;
	`,
];

/** Une position publiée, et ce qu'on publiait alors du véhicule. */
export type TimelineRecord = {
	/** « TCAR:6232 ». */
	vehicleId: string;
	positionAt: number | null;
	latitude: number;
	longitude: number;
	bearing: number | null;
	label: string | null;
	routeId: string | null;
	directionId: number | null;
	tripId: string | null;
	serviceDate: string | null;
	blockId: string | null;
	stopId: string | null;
	stopSequence: number | null;
	/** VehicleStopStatus : 0 approche, 1 à quai, 2 en route. */
	stopStatus: number | null;
	referenceStopId: string | null;
	scheduledAt: number | null;
	delay: number | null;
};

/** Une position de la timeline : ce qui a été publié, et quand. */
export type TimelinePoint = Omit<TimelineRecord, "vehicleId"> & { recordedAt: number };

/** Un véhicule vu dans la journée. */
export type TimelineVehicle = {
	vehicleId: string;
	firstAt: number;
	lastAt: number;
	positions: number;
	routeIds: string[];
};

type PositionRow = {
	recorded_at: number;
	position_at: number | null;
	latitude: number;
	longitude: number;
	bearing: number | null;
	label: string | null;
	route_id: string | null;
	direction_id: number | null;
	trip_id: string | null;
	service_date: string | null;
	block_id: string | null;
	stop_id: string | null;
	stop_sequence: number | null;
	stop_status: number | null;
	reference_stop_id: string | null;
	scheduled_at: number | null;
	delay: number | null;
};

/**
 * La timeline des véhicules : chaque position publiée de chaque véhicule du réseau — TCAR comme les
 * réseaux relayés —, avec ce qu'on publiait alors de lui. C'est ce qui sort du producteur, toutes
 * corrections faites, et non ce que la source raconte.
 *
 * Un véhicule ne s'inscrit que lorsque ce qu'on publie de lui change : un nouvel horodatage de position
 * suffit, comme une autre course, un autre arrêt ou un autre écart. Republier le même relevé n'écrit
 * rien : un véhicule garé au dépôt, dont la sortie ne renouvelle plus la position, n'inscrit plus rien
 * jusqu'à ce qu'il en ait une nouvelle. Tout s'écrit d'une transaction par relevé.
 *
 * Rien de ce qu'il fait ne fait échouer le feed : une erreur de la base se dit au journal, et le relevé
 * suit son cours.
 */
export function useVehicleTimeline(path: string) {
	mkdirSync(dirname(path), { recursive: true });

	const db = new DatabaseSync(path);
	db.exec("PRAGMA journal_mode = WAL");
	db.exec("PRAGMA synchronous = NORMAL");
	db.exec("PRAGMA busy_timeout = 2000");
	migrate(db);

	const statements = {
		insert: db.prepare(
			`INSERT INTO positions (vehicle_id, recorded_at, position_at, latitude, longitude, bearing, label, route_id,
			 direction_id, trip_id, service_date, block_id, stop_id, stop_sequence, stop_status, reference_stop_id,
			 scheduled_at, delay) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
		),
		upsertDay: db.prepare(
			`INSERT INTO vehicle_days (day, vehicle_id, first_at, last_at, positions) VALUES (?1, ?2, ?3, ?3, 1)
			 ON CONFLICT (day, vehicle_id) DO UPDATE SET last_at = MAX(last_at, excluded.last_at),
			 first_at = MIN(first_at, excluded.first_at), positions = positions + 1`,
		),
		insertRoute: db.prepare(
			"INSERT INTO vehicle_day_routes (day, vehicle_id, route_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
		),
		days: db.prepare("SELECT DISTINCT day FROM vehicle_days ORDER BY day"),
		vehicles: db.prepare("SELECT vehicle_id, first_at, last_at, positions FROM vehicle_days WHERE day = ?"),
		routes: db.prepare("SELECT vehicle_id, route_id FROM vehicle_day_routes WHERE day = ?"),
		vehicleDay: db.prepare("SELECT first_at, last_at FROM vehicle_days WHERE day = ? AND vehicle_id = ?"),
		track: db.prepare(
			`SELECT recorded_at, position_at, latitude, longitude, bearing, label, route_id, direction_id, trip_id,
			 service_date, block_id, stop_id, stop_sequence, stop_status, reference_stop_id, scheduled_at, delay
			 FROM positions WHERE vehicle_id = ? AND recorded_at BETWEEN ? AND ? ORDER BY recorded_at`,
		),
	};

	/** Véhicule → ce qu'on a écrit de lui en dernier, et quand. */
	const lastWrites = new Map<string, { signature: string; at: number }>();
	/** « journée|véhicule|ligne » déjà inscrits. */
	const routesWritten = new Set<string>();
	let routesDay: string | undefined;

	const transaction = (run: () => void) => {
		db.exec("BEGIN");
		try {
			run();
			db.exec("COMMIT");
		} catch (cause) {
			db.exec("ROLLBACK");
			throw cause;
		}
	};

	return {
		/**
		 * Inscrit les positions publiées au relevé `nowSeconds`. Rend le nombre de positions écrites et le
		 * temps passé, en millisecondes.
		 */
		record(records: readonly TimelineRecord[], nowSeconds: number): { written: number; elapsed: number } {
			const started = performance.now();
			let written = 0;
			try {
				const day = dayOf(nowSeconds);
				if (day !== routesDay) {
					routesWritten.clear();
					routesDay = day;
				}

				transaction(() => {
					for (const record of records) {
						const signature = signatureOf(record);
						const last = lastWrites.get(record.vehicleId);
						if (last?.signature === signature) {
							last.at = nowSeconds;
							continue;
						}

						statements.insert.run(
							record.vehicleId,
							nowSeconds,
							record.positionAt,
							Math.round(record.latitude * 1e6),
							Math.round(record.longitude * 1e6),
							record.bearing === null ? null : Math.round(record.bearing),
							record.label,
							record.routeId,
							record.directionId,
							record.tripId,
							record.serviceDate,
							record.blockId,
							record.stopId,
							record.stopSequence,
							record.stopStatus,
							record.referenceStopId,
							record.scheduledAt,
							record.delay,
						);
						statements.upsertDay.run(day, record.vehicleId, nowSeconds);
						if (record.routeId !== null) {
							const key = `${record.vehicleId}|${record.routeId}`;
							if (!routesWritten.has(key)) {
								statements.insertRoute.run(day, record.vehicleId, record.routeId);
								routesWritten.add(key);
							}
						}
						lastWrites.set(record.vehicleId, { signature, at: nowSeconds });
						written += 1;
					}
				});

				for (const [vehicleId, { at }] of lastWrites) if (nowSeconds - at > 3600) lastWrites.delete(vehicleId);
			} catch (cause) {
				console.error("✘ Vehicle timeline: recording failed.", cause);
				written = 0;
			}
			return { written, elapsed: performance.now() - started };
		},

		/** Les journées d'exploitation inscrites, « AAAA-MM-JJ », dans l'ordre. */
		days(): string[] {
			return (statements.days.all() as { day: string }[]).map(({ day }) => day);
		},

		/** Les véhicules vus dans la journée, et les lignes sur lesquelles on les a publiés. */
		vehicles(day: string): TimelineVehicle[] {
			const routes = new Map<string, string[]>();
			for (const { vehicle_id, route_id } of statements.routes.all(day) as { vehicle_id: string; route_id: string }[])
				routes.set(vehicle_id, [...(routes.get(vehicle_id) ?? []), route_id]);

			return (
				statements.vehicles.all(day) as { vehicle_id: string; first_at: number; last_at: number; positions: number }[]
			).map((row) => ({
				vehicleId: row.vehicle_id,
				firstAt: row.first_at,
				lastAt: row.last_at,
				positions: row.positions,
				routeIds: routes.get(row.vehicle_id) ?? [],
			}));
		},

		/** Les positions du véhicule dans la journée, dans l'ordre ; `undefined` s'il n'y a pas été vu. */
		track(vehicleId: string, day: string): TimelinePoint[] | undefined {
			const bounds = statements.vehicleDay.get(day, vehicleId) as { first_at: number; last_at: number } | undefined;
			if (bounds === undefined) return undefined;

			return (statements.track.all(vehicleId, bounds.first_at, bounds.last_at) as PositionRow[]).map((row) => ({
				recordedAt: row.recorded_at,
				positionAt: row.position_at,
				latitude: row.latitude / 1e6,
				longitude: row.longitude / 1e6,
				bearing: row.bearing,
				label: row.label,
				routeId: row.route_id,
				directionId: row.direction_id,
				tripId: row.trip_id,
				serviceDate: row.service_date,
				blockId: row.block_id,
				stopId: row.stop_id,
				stopSequence: row.stop_sequence,
				stopStatus: row.stop_status,
				referenceStopId: row.reference_stop_id,
				scheduledAt: row.scheduled_at,
				delay: row.delay,
			}));
		},
	};
}

export type VehicleTimeline = ReturnType<typeof useVehicleTimeline>;

/** La journée d'exploitation d'un instant : la date locale, la journée commençant à {@link VEHICLE_TIMELINE_DAY_START}. */
export function dayOf(seconds: number): string {
	return Temporal.Instant.fromEpochMilliseconds((seconds - VEHICLE_TIMELINE_DAY_START) * 1000)
		.toZonedDateTimeISO(TIME_ZONE)
		.toPlainDate()
		.toString();
}

/** Tout ce qui, d'un relevé à l'autre, mérite une nouvelle ligne : l'horodatage de la position en premier. */
function signatureOf(record: TimelineRecord): string {
	return [
		record.positionAt,
		record.latitude.toFixed(6),
		record.longitude.toFixed(6),
		record.label,
		record.tripId,
		record.serviceDate,
		record.stopSequence,
		record.stopStatus,
		record.delay,
	].join("|");
}

function migrate(db: DatabaseSync) {
	const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };

	for (let index = version; index < MIGRATIONS.length; index += 1) {
		db.exec("BEGIN");
		try {
			db.exec(MIGRATIONS[index] as string);
			db.exec(`PRAGMA user_version = ${index + 1}`);
			db.exec("COMMIT");
		} catch (cause) {
			db.exec("ROLLBACK");
			throw cause;
		}
	}
}
