import { readFileSync, writeFileSync } from "node:fs";

import type { LineLock } from "./gtfs-rt/use-line-locks.js";
import {
	MISSED_TRIPS_STATE_VERSION,
	type MissedTrip,
	type MissedTripSchedule,
	type RestoredMissedTripsState,
	type ScheduledStop,
} from "./gtfs-rt/use-missed-trips.js";
import type { TrackedVehicle } from "./gtfs-rt/use-movement-tracker.js";
import type { RememberedRun } from "./gtfs-rt/use-stop-time-memory.js";
import type { LocatedVehicle } from "./gtfs-rt/use-vehicle-locator.js";
import type { RegisteredVehicle } from "./gtfs-rt/use-vehicle-registry.js";

/**
 * Tout ce que le producteur sait et que personne d'autre ne saurait lui redire : le mouvement qu'il
 * a constaté, ce qu'il a publié, où il a situé chaque véhicule, les horaires que les sources ont
 * retirés de leurs trip updates, les courses qu'il a vues manquer. Les instantanés qu'il tient des
 * sources amont (vérification, girouettes, charge, trip updates) n'en sont pas : ceux-là se
 * rechargent d'eux-mêmes dès le démarrage, et les relire ne ferait que ressortir du périmé.
 */
export type ProducerState = {
	/**
	 * L'empreinte de position qui date les mouvements, un jeu par flux (cf. `useMovementTracker`).
	 * Les entrées d'une forme antérieure sont jetées : le parc repasse alors par un ou deux relevés
	 * d'attente, le temps qu'un premier mouvement le prouve à nouveau.
	 */
	movements: [string, TrackedVehicle][];
	/** Les entrées du feed, publiées ou en sursis (cf. `useVehicleRegistry`). */
	vehicles: [string, RegisteredVehicle][];
	/**
	 * La ligne où chaque véhicule est verrouillé (cf. `useLineLocks`). Absente d'un état antérieur,
	 * elle repart vide : chaque véhicule se reverrouille à sa première publication.
	 */
	lineLocks: [string, LineLock][];
	/** Le dernier projeté de chaque véhicule sur sa course (cf. `useVehicleLocator`). */
	locations: [string, LocatedVehicle][];
	/** Le dernier horaire annoncé pour chaque arrêt de chaque course (cf. `useStopTimeMemory`). */
	stopTimes: [string, RememberedRun][];
	/**
	 * Les courses vues rouler, celles vues manquer, et celles que l'exploitant a rétablies (cf.
	 * `useMissedTrips`). Le module oublie lui-même les journées révolues. Les constats d'un état
	 * antérieur n'y portent pas ce qu'était la course au GTFS : le module le reprend au démarrage.
	 */
	missedTrips: RestoredMissedTripsState;
	/**
	 * La date du plus récent relevé que le SAE a donné de chaque véhicule (cf. `freshestSaeRecord`).
	 * Sans elle, le premier relevé après un redémarrage prend pour neuve l'entité figée d'une course
	 * achevée, si la course en cours manque ce tour-là, et le véhicule recule. Absente d'un état
	 * antérieur, elle repart vide.
	 */
	freshestSaeRecords: [string, number][];
};

/**
 * Relit l'état laissé par le dernier arrêt du producteur, ou `undefined` pour repartir de rien.
 *
 * Un redémarrage ne doit pas se voir dans le feed : sans cette relecture, tout le parc repasserait
 * par l'attente d'un premier mouvement (cf. `useMovementTracker`) et le feed mettrait de longues
 * minutes à se repeupler — quand il ne ferait pas réapparaître, à l'inverse, des véhicules éteints.
 *
 * L'état est relu quel que soit son âge. Un véhicule peut reparaître des heures après son dernier
 * relevé, et c'est précisément là que la dernière position connue sert : sans elle, le suivi ne sait
 * plus d'où il repart — le locator projette sur toute la shape faute de savoir où il a laissé le
 * véhicule, et le registre republie sur ce que la source raconte. Rien n'y périme donc ; le tri se
 * fait au premier relevé, où le registre laisse tomber ce qui est trop vieux (cf.
 * `useVehicleRegistry`).
 *
 * Un fichier absent, vide, tronqué ou d'un autre format revient au même — il n'y a rien à en tirer,
 * ce n'est pas une erreur.
 */
export function loadState(path: string, nowSeconds: number): ProducerState | undefined {
	let raw: string;

	try {
		raw = readFileSync(path, "utf8");
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
			console.warn("✘ Failed to read state cache — starting fresh.", cause);
		}
		return undefined;
	}

	// Fichier vierge : c'est le gabarit que le montage Docker met en place, pas un état.
	if (raw.trim().length === 0) return undefined;

	let parsed: {
		savedAt?: unknown;
		movements?: unknown;
		vehicles?: unknown;
		lineLocks?: unknown;
		locations?: unknown;
		stopTimes?: unknown;
		missedTrips?: unknown;
		freshestSaeRecords?: unknown;
	};
	try {
		parsed = JSON.parse(raw);
	} catch (cause) {
		console.warn("✘ Malformed state cache — starting fresh.", cause);
		return undefined;
	}

	const savedAt = typeof parsed?.savedAt === "number" ? parsed.savedAt : 0;

	const state: ProducerState = {
		movements: entriesOf(parsed.movements, isTrackedVehicle),
		vehicles: entriesOf(parsed.vehicles, isRegisteredVehicle),
		lineLocks: entriesOf(parsed.lineLocks, isLineLock),
		locations: entriesOf(parsed.locations, isLocatedVehicle),
		stopTimes: entriesOf(parsed.stopTimes, isRememberedRun),
		missedTrips: missedTripsOf(parsed.missedTrips),
		freshestSaeRecords: entriesOf(
			parsed.freshestSaeRecords,
			(payload): payload is number => typeof payload === "number",
		),
	};

	const age = savedAt ? `saved ${Math.round((nowSeconds - savedAt) / 60)} min ago` : "of unknown age";
	console.log(
		`✓ Restored state ${age} (${state.vehicles.length} vehicles, ${state.lineLocks.length} line locks, ${state.movements.length} tracked, ${state.locations.length} located, ${state.stopTimes.length} trips with remembered stop times, ${state.missedTrips.missed.length} missed trips).`,
	);

	return state;
}

/**
 * Réécrit l'état sur disque, horodaté de l'instant de l'écriture.
 *
 * L'écriture se fait en place, sans fichier temporaire : le cache est monté fichier par fichier dans
 * le conteneur, où un renommage ne passerait pas. Un arrêt en plein milieu laisse donc un JSON
 * tronqué — {@link loadState} le jette et repart vierge, ce qui coûte un feed à repeupler et rien de
 * plus.
 */
export function saveState(path: string, state: ProducerState, nowSeconds: number): void {
	try {
		writeFileSync(path, JSON.stringify({ savedAt: nowSeconds, ...state }));
	} catch (cause) {
		console.error("✘ Failed to persist state cache:", cause);
	}
}

// ---

/** Les paires d'un `Map` sérialisé, celles qui ne tiennent pas la route en moins. */
function entriesOf<T>(value: unknown, isValid: (payload: unknown) => payload is T): [string, T][] {
	if (!Array.isArray(value)) return [];

	const entries: [string, T][] = [];

	for (const entry of value) {
		if (!Array.isArray(entry) || entry.length !== 2) continue;
		const [key, payload] = entry;
		if (typeof key !== "string" || !isValid(payload)) continue;
		entries.push([key, payload]);
	}

	return entries;
}

/** Ce que le module des courses non honorées retenait, ce qui ne tient pas la route en moins. */
function missedTripsOf(value: unknown): RestoredMissedTripsState {
	const empty = { version: MISSED_TRIPS_STATE_VERSION, attached: [], completed: [], missed: [], restored: [] };
	if (!isObject(value)) return empty;
	// Des rattachements d'une autre version ne disent pas la même chose (cf. `MISSED_TRIPS_STATE_VERSION`) :
	// le premier relevé les refait. Les constats et les rétablissements, eux, valent toujours.
	const current = value.version === MISSED_TRIPS_STATE_VERSION;
	const completed = current && Array.isArray(value.completed) ? value.completed : [];
	return {
		version: MISSED_TRIPS_STATE_VERSION,
		attached: current ? entriesOf(value.attached, (payload): payload is number => typeof payload === "number") : [],
		completed: completed.filter((run): run is string => typeof run === "string"),
		missed: entriesOf(value.missed, isMissedTrip),
		restored: entriesOf(value.restored, (payload): payload is number => typeof payload === "number"),
	};
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isTrackedVehicle(payload: unknown): payload is TrackedVehicle {
	if (!isObject(payload) || !isObject(payload.readings)) return false;

	for (const reading of Object.values(payload.readings)) {
		if (!isObject(reading)) return false;
		// `movedAt` manque tant qu'aucun mouvement n'a été constaté : JSON n'écrit pas `undefined`.
		if (reading.movedAt !== undefined && typeof reading.movedAt !== "number") return false;
		if (typeof reading.signature !== "string" || !isObject(reading.position)) return false;
	}

	return true;
}

function isRegisteredVehicle(payload: unknown): payload is RegisteredVehicle {
	if (!isObject(payload)) return false;
	// `departsAt` manque pour une entrée sans course, et pour une course dont on ignore l'horaire :
	// JSON n'écrit pas `undefined`.
	if (payload.departsAt !== undefined && typeof payload.departsAt !== "number") return false;
	return isObject(payload.entity) && typeof payload.movedAt === "number";
}

function isLineLock(payload: unknown): payload is LineLock {
	return isObject(payload) && typeof payload.routeId === "string" && typeof payload.confirmedAt === "number";
}

function isLocatedVehicle(payload: unknown): payload is LocatedVehicle {
	if (!isObject(payload)) return false;
	if (typeof payload.tripId !== "string" || typeof payload.distance !== "number") return false;
	if (typeof payload.at !== "number" || !isObject(payload.location)) return false;

	const { currentStopSequence, stopId, currentStatus } = payload.location;
	return typeof currentStopSequence === "number" && typeof stopId === "string" && typeof currentStatus === "number";
}

function isRememberedRun(payload: unknown): payload is RememberedRun {
	if (!Array.isArray(payload)) return false;

	return payload.every((entry) => {
		if (!Array.isArray(entry) || entry.length !== 2) return false;
		const [stopSequence, stopTime] = entry;
		if (typeof stopSequence !== "number" || !isObject(stopTime)) return false;
		// `arrival` ou `departure` manque quand la source ne l'a pas annoncé : JSON n'écrit pas `undefined`.
		if (stopTime.arrival !== undefined && typeof stopTime.arrival !== "number") return false;
		if (stopTime.departure !== undefined && typeof stopTime.departure !== "number") return false;
		return typeof stopTime.stopId === "string" && typeof stopTime.keepUntil === "number";
	});
}

/** Un constat, `schedule` en moins pour ceux d'un état antérieur (cf. `RestoredMissedTripsState`). */
function isMissedTrip(payload: unknown): payload is Omit<MissedTrip, "schedule"> & { schedule?: MissedTripSchedule } {
	if (!isObject(payload)) return false;
	if (typeof payload.tripId !== "string" || typeof payload.date !== "string") return false;
	if (payload.schedule !== undefined && !isMissedTripSchedule(payload.schedule)) return false;
	if (typeof payload.detectedAt !== "number") return false;
	// `absent` et `ghost`, les motifs d'avant la fusion, se relisent `orphan`.
	if (payload.reason === "absent" || payload.reason === "ghost") payload.reason = "orphan";
	return payload.reason === "orphan" || payload.reason === "manual" || payload.reason === "anticipated";
}

function isMissedTripSchedule(payload: unknown): payload is MissedTripSchedule {
	if (!isObject(payload)) return false;
	if (typeof payload.routeId !== "string" || typeof payload.directionId !== "number") return false;
	if (payload.blockId !== null && typeof payload.blockId !== "string") return false;
	return isScheduledStop(payload.departure) && isScheduledStop(payload.arrival);
}

function isScheduledStop(payload: unknown): payload is ScheduledStop {
	return isObject(payload) && typeof payload.stopId === "string" && typeof payload.time === "number";
}
