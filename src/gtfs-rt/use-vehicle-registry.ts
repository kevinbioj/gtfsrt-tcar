import type GtfsRealtime from "gtfs-realtime-bindings";

import { DEPARTURE_GRACE, VEHICLE_MEMORY_DURATION, VEHICLE_STALENESS } from "../config.js";
import type { VehicleLocation } from "./use-vehicle-locator.js";

/**
 * Vrai tant que la course dont le départ est donné n'a pas dépassé son heure de plus de
 * {@link DEPARTURE_GRACE} : le véhicule qui l'assure est alors à son terminus, en attente ou tout
 * juste parti, et son immobilité ne prouve rien contre lui. `undefined` pour un véhicule qui
 * n'attend rien — sans course, ou sur une course dont l'horaire est inconnu.
 *
 * C'est la seule exception aux durées qui règlent la vie d'une entrée, et elle vaut pour toutes :
 * ni {@link VEHICLE_STALENESS}, ni {@link VEHICLE_MEMORY_DURATION}, ni la limite d'immobilité du
 * suivi des mouvements ne court contre un véhicule qui attend son départ. Un service qui reprend
 * dans une heure et demie le laisse donc dans le feed une heure et demie durant, là où le voyageur
 * l'attend.
 */
export function awaitsDeparture(departsAt: number | undefined, nowSeconds: number): boolean {
	return departsAt !== undefined && nowSeconds - departsAt <= DEPARTURE_GRACE;
}

/** Ce que le registre retient d'un véhicule entre deux relevés. */
export type RegisteredVehicle = {
	/** L'entrée telle qu'elle sera émise, position et horodatage compris. */
	entity: GtfsRealtime.transit_realtime.IVehiclePosition;
	/**
	 * Date du dernier mouvement constaté, en secondes epoch — celle que porte `entity.timestamp`.
	 *
	 * C'est elle, et non la date du dernier relevé, qui gouverne la vie de l'entrée : la source
	 * continue d'annoncer un véhicule garé pour la journée, et le dater sur ses relevés le laisserait
	 * dans le feed avec la course de son service du matin.
	 */
	movedAt: number;
	/**
	 * Départ de la course que porte l'entrée, en secondes epoch. `undefined` lorsqu'on ne le connaît
	 * pas, et pour un véhicule publié sans course (haut-le-pied) : il n'attend rien.
	 *
	 * Il tempère `movedAt` : un véhicule qui patiente à son terminus est immobile sans être perdu, et
	 * son entrée lui survit jusqu'à {@link DEPARTURE_GRACE} après son départ.
	 */
	departsAt?: number;
	/**
	 * Quand la course que porte l'entrée lui a été attribuée, en secondes epoch : la publication qui l'a
	 * posée, et non les suivantes qui la confirment. `undefined` sans course, et pour une entrée relue
	 * d'avant ce champ — elle passe alors pour la plus ancienne (cf. {@link dedupe}).
	 */
	assignedAt?: number;
	/**
	 * Date jusqu'à laquelle l'entrée reste émise quoi qu'il arrive, en secondes epoch : l'arrivée de la
	 * course sur laquelle on a soi-même basculé un véhicule que la source a perdu (cf. {@link holdUntil}).
	 * `undefined` hors de ce cas. Une publication la remet à zéro, comme le retrait de la course.
	 */
	heldUntil?: number;
};

/**
 * Le registre des véhicules publiés. À la différence du store qu'il remplace, il n'est pas vidé à
 * chaque relevé : une entrée y survit à l'absence du véhicule dans le flux source, et à l'incapacité
 * de vérifier ce que la source en dit.
 *
 * De là les deux écritures, qui traduisent les deux cas du workflow :
 *
 *  - {@link publish} pour un véhicule vérifié, dont on republie tout ce que la source annonce ;
 *  - {@link refresh} pour un véhicule qu'on ne sait pas vérifier, dont on ne bouge que la position,
 *    son horodatage et le prochain arrêt qui s'en déduit, la course restant celle du dernier passage
 *    vérifié.
 *
 * Et les deux durées : passé {@link VEHICLE_STALENESS} l'entrée cesse d'être émise, passé
 * {@link VEHICLE_MEMORY_DURATION} elle est oubliée. Ni l'une ni l'autre ne court toutefois contre un
 * véhicule qui attend son départ : tant que sa course n'a pas dépassé son heure de départ de
 * {@link DEPARTURE_GRACE}, son immobilité n'a rien d'anormal et son entrée reste (cf.
 * {@link awaitsDeparture}).
 *
 * `restored` rend au registre les entrées du dernier arrêt du producteur (cf. `loadState`) : le
 * feed repart ainsi peuplé, et les véhicules trop vieux en sortent d'eux-mêmes au premier relevé.
 */
export function useVehicleRegistry(restored: Iterable<readonly [string, RegisteredVehicle]> = []) {
	const vehicles = new Map<string, RegisteredVehicle>(restored);

	return {
		/** L'état du registre, tel qu'il sera réécrit sur disque. */
		snapshot(): [string, RegisteredVehicle][] {
			return [...vehicles];
		},

		/** Vrai si le véhicule a déjà été vu en circulation, c'est-à-dire publié au moins une fois. */
		has(vehicleId: string): boolean {
			return vehicles.has(vehicleId);
		},

		/** L'entrée du véhicule telle qu'elle sera émise, `undefined` s'il n'a jamais été publié. */
		entity(vehicleId: string): GtfsRealtime.transit_realtime.IVehiclePosition | undefined {
			return vehicles.get(vehicleId)?.entity;
		},

		/**
		 * La course actuellement retenue pour ce véhicule — celle sur laquelle situer sa position tant
		 * qu'on ne sait pas vérifier ce que la source en dit. `undefined` s'il n'a jamais été publié, ou
		 * s'il l'a été sans course (haut-le-pied).
		 */
		trip(vehicleId: string): string | undefined {
			return vehicles.get(vehicleId)?.entity.trip?.tripId ?? undefined;
		},

		/**
		 * La course retenue pour ce véhicule et sa journée de service, `undefined` s'il n'en a pas (cf.
		 * {@link trip}). Une course publiée sans journée — rattachée à aucune — n'en a pas non plus.
		 */
		run(vehicleId: string): { tripId: string; date: string } | undefined {
			const trip = vehicles.get(vehicleId)?.entity.trip;
			return trip?.tripId && trip.startDate ? { tripId: trip.tripId, date: trip.startDate } : undefined;
		},

		/**
		 * Vrai si la course retenue pour ce véhicule est sur cette ligne et dans ce sens. Faux s'il n'a
		 * jamais été publié, ou s'il l'a été sans course (haut-le-pied).
		 */
		runsOn(vehicleId: string, routeId: string, directionId: number): boolean {
			const trip = vehicles.get(vehicleId)?.entity.trip;
			return !!trip?.tripId && trip.routeId === routeId && (trip.directionId ?? 0) === directionId;
		},

		/**
		 * Le véhicule publié sur cette course de cette journée, hormis `except`, ou `undefined` si aucun
		 * ne l'est. Seule compte une entrée encore émise (cf. {@link publishable}) : un véhicule sorti du
		 * feed ne tient plus rien.
		 */
		holderOf(tripId: string, startDate: string, except: string, nowSeconds: number): string | undefined {
			for (const [vehicleId, registered] of vehicles) {
				if (vehicleId === except || !isPublishable(registered, nowSeconds)) continue;
				const trip = registered.entity.trip;
				if (trip?.tripId === tripId && trip.startDate === startDate) return vehicleId;
			}
			return undefined;
		},

		/**
		 * Retire au véhicule sa course, et ce qui s'en déduisait — quai, rang, départ attendu : un autre
		 * véhicule vient de la reprendre. Il reste publié sur sa position, sans course, jusqu'à ce que la
		 * source lui en confirme une.
		 */
		release(vehicleId: string): void {
			const registered = vehicles.get(vehicleId);
			if (registered === undefined) return;

			const {
				trip: _trip,
				stopId: _stopId,
				currentStopSequence: _sequence,
				currentStatus: _status,
				...rest
			} = registered.entity;
			registered.entity = rest;
			registered.departsAt = undefined;
			registered.assignedAt = undefined;
			registered.heldUntil = undefined;
		},

		/**
		 * Les véhicules émis qui portent une course, avec ce qu'il faut pour juger s'ils la tiennent
		 * encore : sa journée, quand elle leur a été attribuée, et leur dernier mouvement.
		 */
		assignments(
			nowSeconds: number,
		): { vehicleId: string; tripId: string; date: string; assignedAt: number; movedAt: number }[] {
			return [...vehicles].flatMap(([vehicleId, registered]) => {
				const trip = registered.entity.trip;
				if (!trip?.tripId || !trip.startDate || !isPublishable(registered, nowSeconds)) return [];
				return [
					{
						vehicleId,
						tripId: trip.tripId,
						date: trip.startDate,
						assignedAt: registered.assignedAt ?? 0,
						movedAt: registered.movedAt,
					},
				];
			});
		},

		/**
		 * Garantit qu'aucune course n'est émise avec deux véhicules : le dernier à l'avoir reçue la garde,
		 * les autres la perdent (cf. {@link release}). Les règles de `poll` empêchent qu'on l'attribue à
		 * un second véhicule, mais pas qu'un véhicule sorti du feed y revienne avec celle qu'un autre a
		 * reprise entre-temps : son rafraîchissement la lui laisse. Rend les véhicules qui l'ont perdue.
		 */
		dedupe(nowSeconds: number): { vehicleId: string; tripId: string; keptBy: string }[] {
			const byRun = new Map<string, { vehicleId: string; tripId: string; assignedAt: number }[]>();
			for (const assignment of this.assignments(nowSeconds)) {
				const key = `${assignment.tripId}:${assignment.date}`;
				byRun.set(key, [...(byRun.get(key) ?? []), assignment]);
			}

			const released: { vehicleId: string; tripId: string; keptBy: string }[] = [];
			for (const holders of byRun.values()) {
				if (holders.length < 2) continue;
				const [keeper, ...others] = holders.toSorted((a, b) => b.assignedAt - a.assignedAt);
				for (const { vehicleId, tripId } of others) {
					this.release(vehicleId);
					released.push({ vehicleId, tripId, keptBy: keeper?.vehicleId ?? "?" });
				}
			}
			return released;
		},

		/**
		 * Garde l'entrée émise jusqu'à `until` (secondes epoch), immobile ou non : la course qu'on a
		 * soi-même prêtée à un véhicule perdu par la source court jusqu'à son arrivée, et lui avec. La
		 * prochaine publication lève la garde.
		 */
		holdUntil(vehicleId: string, until: number): void {
			const registered = vehicles.get(vehicleId);
			if (registered !== undefined) registered.heldUntil = until;
		},

		/**
		 * Remplace intégralement l'entrée du véhicule par ce que la source vient d'en dire.
		 *
		 * `departsAt` est le départ de la course publiée, en secondes epoch ; il vaut `undefined` quand
		 * on ne le connaît pas, et pour un véhicule publié sans course.
		 */
		publish(
			vehicleId: string,
			entity: GtfsRealtime.transit_realtime.IVehiclePosition,
			movedAt: number,
			departsAt: number | undefined,
		): void {
			const previous = vehicles.get(vehicleId);
			const sameRun =
				!!entity.trip?.tripId &&
				previous?.entity.trip?.tripId === entity.trip.tripId &&
				previous.entity.trip.startDate === entity.trip.startDate;
			const assignedAt = !entity.trip?.tripId ? undefined : sameRun ? previous?.assignedAt : movedAt;
			vehicles.set(vehicleId, { entity, movedAt, departsAt, assignedAt });
		},

		/**
		 * Ne bouge que la position, sa date et le prochain arrêt qui s'en déduit pour un véhicule déjà
		 * connu ; la course, elle, reste celle que le dernier relevé vérifié avait posée. Renvoie faux
		 * lorsque le véhicule n'a jamais été publié : il n'y a alors rien à rafraîchir.
		 *
		 * `location` vaut `undefined` quand on n'a pas su situer le véhicule sur sa course : le quai, le
		 * rang et le statut restent alors ceux du dernier calcul réussi, faute de mieux.
		 */
		refresh(
			vehicleId: string,
			position: GtfsRealtime.transit_realtime.IPosition,
			movedAt: number,
			occupancyStatus: GtfsRealtime.transit_realtime.VehiclePosition.OccupancyStatus | undefined,
			location: VehicleLocation | undefined,
		): boolean {
			const registered = vehicles.get(vehicleId);
			if (registered === undefined) return false;

			registered.entity = { ...registered.entity, position, timestamp: movedAt, occupancyStatus, ...location };
			registered.movedAt = movedAt;
			return true;
		},

		/**
		 * Oublie les véhicules dont le dernier mouvement remonte à plus de
		 * {@link VEHICLE_MEMORY_DURATION}, hormis ceux qui attendent encore leur départ.
		 */
		prune(nowSeconds: number): number {
			let forgotten = 0;

			for (const [vehicleId, registered] of vehicles) {
				if (nowSeconds - registered.movedAt <= VEHICLE_MEMORY_DURATION) continue;
				if (awaitsDeparture(registered.departsAt, nowSeconds)) continue;
				if (isHeld(registered, nowSeconds)) continue;
				vehicles.delete(vehicleId);
				forgotten += 1;
			}

			return forgotten;
		},

		/**
		 * Les entrées à émettre : celles dont le dernier mouvement date de moins de
		 * {@link VEHICLE_STALENESS}, et celles qui attendent leur départ. Les autres restent en mémoire
		 * sans être diffusées — un véhicule que la source a lâché sort ainsi du feed de lui-même, et un
		 * véhicule à l'arrêt une fois passée l'heure à laquelle il aurait dû repartir.
		 */
		publishable(nowSeconds: number): Map<string, GtfsRealtime.transit_realtime.IVehiclePosition> {
			const published = new Map<string, GtfsRealtime.transit_realtime.IVehiclePosition>();

			for (const [vehicleId, registered] of vehicles) {
				if (isPublishable(registered, nowSeconds)) published.set(`VM:TCAR:${vehicleId}`, registered.entity);
			}

			return published;
		},
	};
}

/**
 * Vrai si l'entrée est encore émise : son dernier mouvement date de moins de {@link VEHICLE_STALENESS},
 * elle attend son départ, ou elle est gardée jusqu'à l'arrivée de sa course (cf. `holdUntil`).
 */
function isPublishable(registered: RegisteredVehicle, nowSeconds: number): boolean {
	return (
		nowSeconds - registered.movedAt <= VEHICLE_STALENESS ||
		awaitsDeparture(registered.departsAt, nowSeconds) ||
		isHeld(registered, nowSeconds)
	);
}

/** Vrai tant que l'entrée est gardée dans le feed (cf. {@link RegisteredVehicle.heldUntil}). */
function isHeld(registered: RegisteredVehicle, nowSeconds: number): boolean {
	return registered.heldUntil !== undefined && nowSeconds <= registered.heldUntil;
}
