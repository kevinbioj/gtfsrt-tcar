import type GtfsRealtime from "gtfs-realtime-bindings";
import {
	ANTICIPATED_MISSED_TRIP_GAP,
	ANTICIPATED_MISSED_TRIPS,
	FINISHED_TRIP_RETENTION,
	LATE_ATTACHMENT_TRIPS,
	MISSED_TRIP_GRACE,
	MISSED_TRIP_VEHICLE_SILENCE,
	ORPHAN_TRIP_DELAY,
} from "../config.js";
import { HOME_NETWORK, networkOf } from "../utils/network.js";
import { type ServiceDay, type ServiceRun, serviceDays, tripRun } from "./scheduled-trips.js";
import { normalizeStopName, type StaticGtfs, type TripStop } from "./use-static-gtfs.js";

/**
 * Pourquoi une course passe pour non honorée :
 *
 *  - `orphan` : aucun véhicule ne la porte — personne ne l'a prise, ou celui qui l'avait l'a lâchée.
 *    Que le SAE la publie encore ou non n'y change rien ;
 *  - `manual` : l'exploitant l'a supprimée à la main (cf. `cancelManually`). Elle le reste quoi qu'il
 *    arrive — un véhicule qui s'y rattache n'y change rien —, jusqu'à ce qu'il la rétablisse ;
 *  - `anticipated` : elle n'est pas encore partie, mais sa voiture n'a pas été honorée sur une course
 *    précédente, orpheline : elle est supprimée d'avance (cf. {@link ANTICIPATED_MISSED_TRIPS}), tant
 *    qu'aucun véhicule ne se montre sur la voiture.
 */
export type MissedReason = "orphan" | "manual" | "anticipated";

/** Un arrêt de l'horaire théorique : son quai, et son heure en secondes depuis le minuit de la journée de service. */
export type ScheduledStop = { stopId: string; time: number };

/**
 * Ce qu'était la course au GTFS quand on l'a constatée non honorée : sa ligne, son sens, la voiture qui
 * la portait (`block_id`, « TCAR:01-03 » ; `null` sans elle), ses départ et arrivée théoriques. Le
 * constat s'y tient jusqu'au bout de la journée : un GTFS rechargé qui renumérote ses voitures, décale
 * la course ou ne la décrit plus n'y change rien.
 */
export type MissedTripSchedule = {
	routeId: string;
	directionId: number;
	blockId: string | null;
	departure: ScheduledStop;
	arrival: ScheduledStop;
};

/**
 * Une course constatée non honorée : sa journée de service, le motif, quand on l'a constaté, et ce
 * qu'elle était alors au GTFS.
 */
export type MissedTrip = {
	tripId: string;
	date: string;
	reason: MissedReason;
	detectedAt: number;
	schedule: MissedTripSchedule;
};

/**
 * Version de l'état des rattachements (`attached`, `completed`). Ceux d'une autre version sont jetés à
 * la relecture (cf. `loadState`) : jusqu'à la version 2, le module tenait des preuves de circulation
 * définitives — un écart à l'horaire suffisait —, quand seul compte désormais le véhicule rattaché.
 */
export const MISSED_TRIPS_STATE_VERSION = 3;

/** Ce que le module retient d'un relevé à l'autre, et d'un démarrage à l'autre (cf. `loadState`). */
export type MissedTripsState = {
	/** La version des rattachements (cf. {@link MISSED_TRIPS_STATE_VERSION}). */
	version: number;
	/** Course (cf. `tripRun`) → la dernière fois qu'un véhicule y était rattaché, en secondes epoch. */
	attached: [string, number][];
	/** Les courses dont le véhicule a atteint le terminus : elles sont finies. */
	completed: string[];
	/** Les courses constatées non honorées. */
	missed: [string, MissedTrip][];
	/** Les courses que l'exploitant a rétablies, et quand. */
	restored: [string, number][];
};

/**
 * L'état tel qu'il se relit sur disque : les constats d'avant `schedule` n'en portent pas — le module
 * le reprend du GTFS au démarrage (cf. {@link useMissedTrips}).
 */
export type RestoredMissedTripsState = Omit<MissedTripsState, "missed"> & {
	missed: [string, Omit<MissedTrip, "schedule"> & { schedule?: MissedTripSchedule }][];
};

/**
 * Fraîcheur au-delà de laquelle un véhicule n'est plus rattaché à la course « en ce moment », en
 * secondes : quelques relevés des positions manqués.
 */
const ATTACHED_WINDOW = 60;

/**
 * Écart à l'horaire théorique au-delà duquel un horaire annoncé est du temps réel, en secondes. Le SAE
 * recopie à la seconde l'horaire d'une course que personne ne tient ; la marge couvre un GTFS qui
 * n'arrondit pas comme lui — celui de l'ancien GTFS-RT n'est pas le nôtre.
 */
const DEVIATION_TOLERANCE = 60;

/**
 * Silence au-delà duquel le flux des positions SAE ne dit plus rien des véhicules, en secondes. Il se
 * relève toutes les dix secondes : une minute sans relevé exploitable, c'est une panne, et une course
 * sans véhicule n'y prouverait rien.
 */
const VEHICLE_FEED_SILENCE = 60;

/**
 * Les courses qui ne circulent pas faute de matériel, et ce qu'on en publie.
 *
 * Une seule preuve qu'une course roule : un véhicule y est rattaché dans le feed — une fois corrigé de
 * ce que la source dit de faux (cf. `poll`) : elle prête volontiers à un véhicule la course d'une autre
 * ligne. Ni le trip update ni son écart à l'horaire ne prouvent rien : le SAE annonce des retards sur
 * des courses que personne ne tient.
 *
 * Une course est donc supprimée quand son départ — celui qu'annoncent les trip updates, à défaut le
 * théorique — est passé de {@link MISSED_TRIP_GRACE}, et qu'aucun véhicule n'y est rattaché depuis
 * {@link ORPHAN_TRIP_DELAY} : elle n'a pas de véhicule, ou elle a perdu le sien (`orphan`). Que le SAE
 * la publie encore ou non n'y change rien. Une course que le SAE ne rattache qu'en route — le métro
 * Boulingrin > Technopôle — se juge à partir de ce point-là plutôt que de son départ (cf.
 * {@link attachmentDelay}).
 *
 * Le constat suit le véhicule, dans les deux sens : un véhicule qui s'y rattache le lève, et une course
 * qui le perd de nouveau redevient orpheline au même délai. Il ne se fait que pendant que la course doit
 * rouler, jusqu'à son arrivée — annoncée ou théorique, la plus tardive —, et jamais sur une course dont
 * le véhicule a atteint le terminus : elle est finie, fût-ce en avance, et il est passé à la suivante.
 *
 * Rien ne se conclut quand l'un des deux flux SAE est en panne : toutes les courses y passeraient pour
 * absentes. Une course orpheline ne se constate, ni ne se publie supprimée, que si au moins un véhicule
 * du flux des positions a été mis à jour depuis {@link MISSED_TRIP_VEHICLE_SILENCE} : un flux qui a
 * planté peut garder un en-tête frais et quelques véhicules figés, et plus aucune course n'y porterait
 * de véhicule.
 *
 * Une voiture non honorée ne fait pas non plus ses courses suivantes : les {@link ANTICIPATED_MISSED_TRIPS}
 * qui suivent une course orpheline sont supprimées d'avance (`anticipated`), sauf à partir de celle qui
 * part plus de {@link ANTICIPATED_MISSED_TRIP_GAP} après l'arrivée de la précédente — une relève, un
 * véhicule de remplacement ont le temps de venir. Un véhicule qui se montre sur l'une d'elles — à son
 * terminus, avant même son départ — lève la suppression d'avance à partir d'elle, et un véhicule qui se
 * rattache enfin à la course orpheline la lève toute. À son départ, une course supprimée d'avance qui n'a
 * toujours pas de véhicule se juge comme les autres, et devient orpheline à son tour.
 *
 * Un constat tient jusqu'au bout de la journée, même quand la course sort du flux SAE à son heure
 * d'arrivée, à moins qu'un véhicule ne s'y rattache ou que l'exploitant ne la rétablisse. Le
 * rétablissement ne vaut que pour cette course-là, ce jour-là : tout s'oublie avec la journée de
 * service (cf. `prune`).
 *
 * Un redémarrage ne change rien au compte des courses supprimées. `restored` rend au module ce qu'il
 * savait au dernier arrêt du producteur — constats, rattachements, rétablissements —, et le premier
 * relevé juge toutes les courses en cours, y compris celles parties pendant l'arrêt.
 */
export function useMissedTrips(staticGtfs: { data: StaticGtfs }, restored?: RestoredMissedTripsState) {
	const attachedAt = new Map(restored?.attached ?? []);
	const completed = new Set(restored?.completed ?? []);
	const missed = new Map<string, MissedTrip>();
	// Un constat d'avant `schedule` le reprend du GTFS chargé ; celui que ce GTFS ne décrit plus est oublié.
	for (const [run, trip] of restored?.missed ?? []) {
		const schedule = trip.schedule ?? scheduleOf(staticGtfs.data, trip.tripId);
		if (schedule !== undefined) missed.set(run, { ...trip, schedule });
	}
	const restoredAt = new Map(restored?.restored ?? []);
	/** Le dernier relevé exploitable du flux des positions SAE, en secondes epoch. */
	let vehicleFeedAt: number | undefined;
	/** La plus récente mise à jour d'un véhicule du flux des positions SAE, en secondes epoch. */
	let vehicleUpdatedAt: number | undefined;

	/** Plus aucun véhicule n'est mis à jour : l'absence de véhicule sur une course ne prouve plus rien. */
	const orphansSuspended = (nowSeconds: number) =>
		vehicleUpdatedAt === undefined || nowSeconds - vehicleUpdatedAt > MISSED_TRIP_VEHICLE_SILENCE;

	/**
	 * Oublie les journées révolues : tout ce qui date d'avant-hier, et les courses de la veille arrivées
	 * depuis plus de {@link FINISHED_TRIP_RETENTION} — elles ont quitté le feed. Un constat se juge sur
	 * l'arrivée qu'il a retenue, le reste sur celle du GTFS chargé.
	 */
	const prune = (nowSeconds: number) => {
		const gtfs = staticGtfs.data;
		const [yesterday, today] = serviceDays(gtfs, [-1, 0]) as [ServiceDay, ServiceDay];
		const keeps = (run: string, arrival = gtfs.tripArrivals.get(splitRun(run).tripId)) => {
			const { date } = splitRun(run);
			// Une course de demain — supprimée à la main d'avance — se garde jusqu'à son jour.
			if (date >= today.date) return true;
			if (date !== yesterday.date) return false;
			return arrival !== undefined && yesterday.midnight + arrival + FINISHED_TRIP_RETENTION >= nowSeconds;
		};
		for (const run of attachedAt.keys()) if (!keeps(run)) attachedAt.delete(run);
		for (const run of completed) if (!keeps(run)) completed.delete(run);
		for (const [run, trip] of missed) if (!keeps(run, trip.schedule.arrival.time)) missed.delete(run);
		for (const run of restoredAt.keys())
			if (!keeps(run, missed.get(run)?.schedule.arrival.time)) restoredAt.delete(run);
	};

	/** Un véhicule est-il rattaché à la course en ce moment ? */
	const isAttached = (run: string, nowSeconds: number) => {
		const at = attachedAt.get(run);
		return at !== undefined && nowSeconds - at <= ATTACHED_WINDOW;
	};

	/** La course constatée non honorée est-elle à publier supprimée en ce moment ? */
	const isPublishedCancelled = (run: string, nowSeconds: number) => {
		const trip = missed.get(run);
		if (trip === undefined || restoredAt.has(run)) return false;
		if (trip.reason === "manual") return true;
		// Orpheline, ou supprimée d'avance : un véhicule qui s'y montre la lève sur-le-champ.
		return !isAttached(run, nowSeconds) && !orphansSuspended(nowSeconds);
	};

	prune(Math.floor(Date.now() / 1000));

	return {
		/** L'état du module, tel qu'il sera réécrit sur disque. */
		snapshot(): MissedTripsState {
			return {
				version: MISSED_TRIPS_STATE_VERSION,
				attached: [...attachedAt],
				completed: [...completed],
				missed: [...missed],
				restored: [...restoredAt],
			};
		},

		/** Le flux des positions SAE a répondu, avec des véhicules et un relevé frais. */
		vehicleFeedReceived(nowSeconds: number): void {
			vehicleFeedAt = nowSeconds;
		},

		/**
		 * La plus récente mise à jour d'un véhicule dans ce relevé du flux des positions SAE. Bornée à
		 * l'instant du relevé : un horodatage dans le futur ne repousse pas le garde-fou.
		 */
		vehicleUpdated(timestamp: number, nowSeconds: number): void {
			const bounded = Math.min(timestamp, nowSeconds);
			if (vehicleUpdatedAt === undefined || bounded > vehicleUpdatedAt) vehicleUpdatedAt = bounded;
		},

		/**
		 * Un véhicule est publié sur cette course, après correction de ce que la source en dit — exemplaire,
		 * ligne, mouvement. `atTerminus` : il se dirige vers son dernier arrêt, ou y est — la course est
		 * finie, quoi qu'il fasse ensuite.
		 */
		observeVehicle(run: ServiceRun, atTerminus: boolean, nowSeconds: number): void {
			const key = tripRun(run.tripId, run.date);
			attachedAt.set(key, nowSeconds);
			if (atTerminus) completed.add(key);
		},

		/**
		 * Constate, au relevé des trip updates, les courses qui ne circulent pas.
		 *
		 *  - `departsAt`, `arrivesAt` : le départ et l'arrivée de la course, en secondes epoch — annoncés
		 *    par les trip updates, à défaut théoriques ; `undefined` quand on les ignore ;
		 *  - `tripFeedHealthy` : le flux des trip updates SAE a répondu ce tour-ci, frais et non vide ;
		 *  - `judged` : la course relève-t-elle de ce constat — ligne à vrai temps réel, course qu'aucune
		 *    modification n'annule déjà ;
		 *  - `exempt` : la course est-elle soustraite au constat — sous-traitée à TNI (cf. `isTniBlock`) —
		 *    ce jour-là : elle n'est pas jugée, et le constat qu'on en avait déjà fait est oublié.
		 *
		 * Rend les courses nouvellement constatées, pour le journal, et si les constats sont suspendus faute
		 * de véhicule mis à jour (cf. {@link MISSED_TRIP_VEHICLE_SILENCE}).
		 */
		evaluate({
			departsAt,
			arrivesAt,
			tripFeedHealthy,
			judged,
			exempt,
			nowSeconds,
		}: {
			departsAt: (run: ServiceRun) => number | undefined;
			arrivesAt: (run: ServiceRun) => number | undefined;
			tripFeedHealthy: boolean;
			judged: (tripId: string, midnight: number) => boolean;
			exempt: (tripId: string, midnight: number) => boolean;
			nowSeconds: number;
		}): { detected: MissedTrip[]; paused: boolean; orphansPaused: boolean } {
			prune(nowSeconds);
			const gtfs = staticGtfs.data;
			const days = serviceDays(gtfs, [-1, 0]);

			// Une course soustraite au constat n'est plus publiée supprimée, même constatée avant
			// l'exemption — ou par un producteur qui ne la connaissait pas. Une course qui a retrouvé un
			// véhicule ne l'est plus non plus : le constat tombe, et se refera si elle le perd encore. Une
			// course dont le départ théorique n'est pas venu ne peut être orpheline, non plus : le constat
			// tenait d'un départ annoncé pour un autre exemplaire (cf. `evaluate`).
			for (const [run, { tripId, date, reason, schedule }] of missed) {
				// Supprimée à la main : elle ne tombe que rétablie. Supprimée d'avance : elle suit la voiture
				// (cf. `anticipate`).
				if (reason !== "orphan") continue;
				const midnight = days.find((day) => day.date === date)?.midnight;
				const isExempt = midnight === undefined || exempt(tripId, midnight);
				const isDue = midnight !== undefined && midnight + schedule.departure.time <= nowSeconds;
				if (!isExempt && isDue && !isAttached(run, nowSeconds)) continue;
				missed.delete(run);
				restoredAt.delete(run);
			}

			/**
			 * Les courses que leur voiture, non honorée sur une course orpheline, ne fera pas non plus :
			 * jusqu'à {@link ANTICIPATED_MISSED_TRIPS} à sa suite, tant que chacune part au plus
			 * {@link ANTICIPATED_MISSED_TRIP_GAP} après l'arrivée de la précédente, et qu'aucun véhicule ne
			 * s'est montré sur elle — il honore la voiture à partir de là. Une course que l'exploitant a
			 * rétablie n'en entraîne aucune. Celles qui ne sont plus à supprimer d'avance tombent ; rend les
			 * nouvelles, pour le journal.
			 *
			 * Ne dépend que de ce que le module sait déjà : se fait aussi quand le constat est suspendu, pour
			 * qu'un véhicule qui s'y montre la lève sans attendre le retour des flux.
			 */
			const anticipate = (): MissedTrip[] => {
				const wanted = new Map<string, ServiceRun>();
				for (const [run, { date, reason, schedule }] of missed) {
					if (reason !== "orphan" || restoredAt.has(run) || schedule.blockId === null) continue;
					const day = days.find((candidate) => candidate.date === date);
					if (day === undefined) continue;

					let previousArrival = schedule.arrival.time;
					let remaining = ANTICIPATED_MISSED_TRIPS;
					for (const tripId of voitureTrips(gtfs, schedule.blockId)) {
						if (remaining === 0) break;
						const meta = gtfs.trips.get(tripId);
						const departure = gtfs.tripDepartures.get(tripId);
						const arrival = gtfs.tripArrivals.get(tripId);
						if (meta === undefined || !day.services.has(meta.serviceId)) continue;
						if (departure === undefined || arrival === undefined || departure <= schedule.departure.time) continue;
						if (departure - previousArrival > ANTICIPATED_MISSED_TRIP_GAP) break;

						const next = tripRun(tripId, date);
						// Un véhicule s'y est montré : la voiture est honorée à partir d'elle.
						if (attachedAt.has(next) || completed.has(next)) break;
						remaining -= 1;
						previousArrival = arrival;
						if (exempt(tripId, day.midnight) || !judged(tripId, day.midnight)) continue;
						wanted.set(next, { tripId, date });
					}
				}

				for (const [run, { reason }] of missed) {
					if (reason !== "anticipated" || wanted.has(run)) continue;
					missed.delete(run);
					restoredAt.delete(run);
				}
				const added: MissedTrip[] = [];
				for (const [run, { tripId, date }] of wanted) {
					if (missed.has(run)) continue;
					const schedule = scheduleOf(gtfs, tripId);
					if (schedule === undefined) continue;
					const trip: MissedTrip = { tripId, date, reason: "anticipated", detectedAt: nowSeconds, schedule };
					missed.set(run, trip);
					added.push(trip);
				}
				return added;
			};

			const paused =
				!tripFeedHealthy || vehicleFeedAt === undefined || nowSeconds - vehicleFeedAt > VEHICLE_FEED_SILENCE;
			const orphansPaused = orphansSuspended(nowSeconds);
			// Sans véhicule mis à jour, rien ne se constate : ce sera au retour du flux.
			if (paused || orphansPaused) return { detected: anticipate(), paused, orphansPaused };

			const detected: MissedTrip[] = [];
			for (const { date, midnight, services } of days) {
				for (const serviceId of services) {
					for (const tripId of gtfs.serviceTrips.get(serviceId) ?? []) {
						const run = tripRun(tripId, date);
						// Supprimée d'avance, elle se juge à son départ comme les autres : orpheline, elle l'est
						// pour de bon.
						if ((missed.has(run) && missed.get(run)?.reason !== "anticipated") || completed.has(run)) continue;

						const departure = departsAt({ tripId, date });
						const arrival = arrivesAt({ tripId, date });
						if (departure === undefined || arrival === undefined) continue;
						const judgedFrom = departure + attachmentDelay(gtfs, tripId);
						if (judgedFrom + MISSED_TRIP_GRACE > nowSeconds || arrival < nowSeconds) continue;
						// Le départ annoncé ne devance jamais de beaucoup le théorique : une course dont celui-ci
						// n'est pas venu n'est pas partie, quoi qu'on lui prête.
						const scheduledDeparture = gtfs.tripDepartures.get(tripId);
						if (scheduledDeparture === undefined || midnight + scheduledDeparture > nowSeconds) continue;

						// Orpheline : jamais de véhicule, ou plus depuis ORPHAN_TRIP_DELAY.
						const lastAttached = attachedAt.get(run);
						if (lastAttached !== undefined && nowSeconds - lastAttached <= ORPHAN_TRIP_DELAY) continue;
						if (networkOf(tripId) !== HOME_NETWORK || exempt(tripId, midnight) || !judged(tripId, midnight)) continue;

						const schedule = scheduleOf(gtfs, tripId);
						if (schedule === undefined) continue;
						const trip: MissedTrip = { tripId, date, reason: "orphan", detectedAt: nowSeconds, schedule };
						missed.set(run, trip);
						detected.push(trip);
					}
				}
			}

			detected.push(...anticipate());
			return { detected, paused, orphansPaused };
		},

		/**
		 * Supprime la course à la main, pour sa journée : elle est publiée supprimée quoi qu'il arrive, jusqu'à
		 * ce qu'on la rétablisse (cf. {@link setRestored}). Une course déjà constatée non honorée le devient
		 * à la main ; rétablie, elle est de nouveau supprimée. `false` pour une course que le GTFS ne décrit
		 * pas, ou déjà supprimée à la main et pas rétablie.
		 */
		cancelManually(run: ServiceRun, nowSeconds: number): boolean {
			const key = tripRun(run.tripId, run.date);
			const previous = missed.get(key);
			if (previous?.reason === "manual" && !restoredAt.has(key)) return false;

			const schedule = previous?.schedule ?? scheduleOf(staticGtfs.data, run.tripId);
			if (schedule === undefined) return false;
			missed.set(key, { tripId: run.tripId, date: run.date, reason: "manual", detectedAt: nowSeconds, schedule });
			restoredAt.delete(key);
			return true;
		},

		/** La course est-elle à publier supprimée ? */
		isCancelled(tripId: string, date: string): boolean {
			return isPublishedCancelled(tripRun(tripId, date), Math.floor(Date.now() / 1000));
		},

		/**
		 * Rétablit la course — elle repart de ce que publie le GTFS-RT source —, ou la supprime à nouveau. `false`
		 * pour une course qui n'est pas, ou plus, constatée non honorée.
		 */
		setRestored(run: string, restored: boolean, nowSeconds: number): boolean {
			if (!missed.has(run)) return false;
			if (restored) restoredAt.set(run, restoredAt.get(run) ?? nowSeconds);
			else restoredAt.delete(run);
			return true;
		},

		/** Les courses non honorées de la journée, rétablies comprises. */
		list(): (MissedTrip & { run: string; restoredAt: number | null })[] {
			return [...missed].map(([run, trip]) => ({ ...trip, run, restoredAt: restoredAt.get(run) ?? null }));
		},

		/**
		 * Combien de courses sont publiées supprimées dans la journée, combien le sont en ce moment — celles
		 * dont le départ théorique est passé et pas l'arrivée —, combien le sont pour plus tard — départ
		 * théorique à venir —, combien ont été rétablies, et combien ne sont plus publiées supprimées faute
		 * de véhicule mis à jour (cf. {@link MISSED_TRIP_VEHICLE_SILENCE}). `anticipated` : celles d'entre
		 * les publiées qui le sont d'avance, leur voiture n'ayant pas été honorée.
		 */
		counts(nowSeconds: number): {
			cancelled: number;
			ongoing: number;
			upcoming: number;
			anticipated: number;
			restored: number;
			suspended: number;
		} {
			const days = serviceDays(staticGtfs.data, [-1, 0, 1]);
			let cancelled = 0;
			let ongoing = 0;
			let upcoming = 0;
			let anticipated = 0;
			let restored = 0;
			let suspended = 0;
			for (const [run, { date, reason, schedule }] of missed) {
				if (restoredAt.has(run)) {
					restored += 1;
					continue;
				}
				if (!isPublishedCancelled(run, nowSeconds)) {
					suspended += 1;
					continue;
				}
				cancelled += 1;
				if (reason === "anticipated") anticipated += 1;
				const midnight = days.find((day) => day.date === date)?.midnight;
				if (midnight === undefined) continue;
				if (midnight + schedule.departure.time > nowSeconds) upcoming += 1;
				else if (midnight + schedule.arrival.time >= nowSeconds) ongoing += 1;
			}
			return { cancelled, ongoing, upcoming, anticipated, restored, suspended };
		},
	};
}

export type MissedTrips = ReturnType<typeof useMissedTrips>;

/**
 * Le trip update annonce-t-il un écart à l'horaire théorique ? Un retard ou une avance, ou à défaut
 * un horaire qui s'en écarte de plus de {@link DEVIATION_TOLERANCE} : c'est du temps réel, quelqu'un
 * tient la course. Une course que personne ne tient ressort au contraire sans retard, à l'horaire
 * théorique exact.
 *
 * L'arrivée se compare à l'arrivée théorique — le GTFS n'en porte pas d'autre —, et le départ
 * seulement à défaut d'arrivée : au premier arrêt, les deux se confondent.
 */
export function deviatesFromSchedule(
	tripUpdate: GtfsRealtime.transit_realtime.ITripUpdate,
	schedule: readonly TripStop[] | undefined,
	midnight: number,
): boolean {
	const scheduled = new Map(schedule?.map(({ stopSequence, arrival }) => [stopSequence, midnight + arrival]));

	for (const { stopSequence, arrival, departure } of tripUpdate.stopTimeUpdate ?? []) {
		if (Number(arrival?.delay ?? 0) !== 0 || Number(departure?.delay ?? 0) !== 0) return true;

		const expected = typeof stopSequence === "number" ? scheduled.get(stopSequence) : undefined;
		const announced = Number(arrival?.time ?? 0) || Number(departure?.time ?? 0);
		if (expected !== undefined && announced !== 0 && Math.abs(announced - expected) > DEVIATION_TOLERANCE) return true;
	}

	return false;
}

/**
 * Ce que le GTFS dit de la course, tel qu'un constat le retient (cf. {@link MissedTripSchedule}) ;
 * `undefined` pour une course qu'il ne décrit pas, ou sans horaire.
 */
export function scheduleOf(gtfs: StaticGtfs, tripId: string): MissedTripSchedule | undefined {
	const meta = gtfs.trips.get(tripId);
	const stops = gtfs.tripStopSequences.get(tripId);
	const first = stops?.[0];
	const last = stops?.at(-1);
	const departure = gtfs.tripDepartures.get(tripId);
	const arrival = gtfs.tripArrivals.get(tripId);
	if (meta === undefined || first === undefined || last === undefined) return undefined;
	if (departure === undefined || arrival === undefined) return undefined;
	return {
		routeId: meta.routeId,
		directionId: meta.directionId,
		blockId: meta.blockId === "" ? null : meta.blockId,
		departure: { stopId: first.stopId, time: departure },
		arrival: { stopId: last.stopId, time: arrival },
	};
}

/** Voiture (`block_id`) → ses courses, toutes journées confondues, par départ théorique ; par GTFS chargé. */
const voitureTripsIndex = new WeakMap<StaticGtfs, Map<string, string[]>>();

/**
 * Les courses de la voiture, dans l'ordre de leur départ théorique, toutes journées de service confondues :
 * à chacun de ne garder que celles d'une journée (cf. `ServiceDay.services`).
 */
function voitureTrips(gtfs: StaticGtfs, blockId: string): readonly string[] {
	let index = voitureTripsIndex.get(gtfs);
	if (index === undefined) {
		index = new Map();
		for (const [tripId, { blockId: block }] of gtfs.trips) {
			if (block === "") continue;
			const trips = index.get(block) ?? [];
			trips.push(tripId);
			index.set(block, trips);
		}
		const departure = (tripId: string) => gtfs.tripDepartures.get(tripId) ?? Number.POSITIVE_INFINITY;
		for (const trips of index.values()) trips.sort((a, b) => departure(a) - departure(b));
		voitureTripsIndex.set(gtfs, index);
	}
	return index.get(blockId) ?? [];
}

/** Les quais de chaque entrée de {@link LATE_ATTACHMENT_TRIPS}, par GTFS chargé. */
const lateAttachmentStops = new WeakMap<
	StaticGtfs,
	{ routeId: string; from: Set<string>; to: Set<string>; attachedBy: Set<string> }[]
>();

/**
 * Le temps qui sépare, à l'horaire théorique, le départ de la course de l'arrêt où le SAE lui rattache
 * enfin son véhicule (cf. {@link LATE_ATTACHMENT_TRIPS}), en secondes ; 0 pour une course qu'il rattache
 * dès le départ.
 */
export function attachmentDelay(gtfs: StaticGtfs, tripId: string): number {
	const routeId = gtfs.trips.get(tripId)?.routeId;
	if (routeId === undefined || !LATE_ATTACHMENT_TRIPS.some((entry) => entry.routeId === routeId)) return 0;

	let entries = lateAttachmentStops.get(gtfs);
	if (entries === undefined) {
		const quays = (name: string) => gtfs.stopNameIndex.get(normalizeStopName(name)) ?? new Set<string>();
		entries = LATE_ATTACHMENT_TRIPS.map(({ routeId, from, to, attachedBy }) => ({
			routeId,
			from: quays(from),
			to: quays(to),
			attachedBy: quays(attachedBy),
		}));
		lateAttachmentStops.set(gtfs, entries);
	}

	const stops = gtfs.tripStopSequences.get(tripId);
	const first = stops?.[0];
	const last = stops?.at(-1);
	const departure = gtfs.tripDepartures.get(tripId);
	if (stops === undefined || first === undefined || last === undefined || departure === undefined) return 0;

	for (const entry of entries) {
		if (entry.routeId !== routeId || !entry.from.has(first.stopId) || !entry.to.has(last.stopId)) continue;
		const passage = stops.find(({ stopId }) => entry.attachedBy.has(stopId))?.arrival;
		if (passage !== undefined && Number.isFinite(passage) && passage > departure) return passage - departure;
	}
	return 0;
}

/** La course et la journée de service d'une clé `tripRun` — l'identifiant de course porte lui-même des « : ». */
export function splitRun(run: string): { tripId: string; date: string } {
	const separator = run.lastIndexOf(":");
	return { tripId: run.slice(0, separator), date: run.slice(separator + 1) };
}
