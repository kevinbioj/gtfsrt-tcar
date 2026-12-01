import type GtfsRealtime from "gtfs-realtime-bindings";

import { RELAYED_BLOCK_CHANGE_CONFIRMATION, RELAYED_BLOCK_LOCK_MEMORY } from "../config.js";

/** Ce que le verrou retient d'un véhicule relayé. */
type RelayedBlockLock = {
	/** La dernière course qu'on a laissée passer, telle qu'on l'a publiée. */
	trip: GtfsRealtime.transit_realtime.ITripDescriptor;
	/** La voiture qui tient le véhicule (cf. {@link voitureOf}). */
	voiture: string;
	/** Dernière capture où la source prêtait une course au véhicule, en secondes epoch. */
	claimedAt: number;
	/** L'autre voiture que la source annonce sans interruption, et depuis quand. */
	pending?: { voiture: string; since: number };
	/** La course écartée à la dernière capture : ses trip updates ne nomment plus le véhicule. */
	rejectedTripId?: string;
};

/**
 * Le verrou de voiture d'un réseau relayé (cf. `RelayedNetwork.lockBlocks`), une instance par réseau :
 * chaque capture ne parle que du sien.
 *
 * La source prête parfois à un véhicule la course d'un autre, le temps de quelques relevés — sur une
 * autre ligne, le plus souvent. Faute de girouette ou de flux de contrôle pour la démentir, c'est la
 * voiture (`block_id`) qui tranche : un bus reste sur la sienne, et toute course qu'elle porte passe
 * d'emblée, quelle qu'en soit la ligne (TAE, voiture 901 : course F, puis course I).
 *
 * Une course d'une autre voiture n'est crue qu'au bout de {@link RELAYED_BLOCK_CHANGE_CONFIRMATION} de
 * captures consécutives qui la maintiennent — une capture qui rend au véhicule sa voiture, ou qui le
 * donne sans course, ou sans lui, remet le compte à zéro. D'ici là, seule la position passe : la
 * course publiée reste la dernière qu'on a laissée passer, et ce que la source dit de l'arrêt — quai,
 * rang, statut — est retiré, puisqu'il se rapporte à la course écartée.
 *
 * Un véhicule que la source n'a plus mis sur aucune course depuis {@link RELAYED_BLOCK_LOCK_MEMORY}
 * — hors du flux, ou sans course — perd son verrou : il repart le lendemain, ou après sa pause, sur
 * la voiture qu'on lui annonce.
 */
export function useRelayedBlockLocks(
	/** La voiture (`block_id`) d'une course du GTFS publié, `undefined` s'il n'en dit rien. */
	blockOf: (tripId: string) => string | undefined,
) {
	const locks = new Map<string, RelayedBlockLock>();

	/**
	 * La voiture d'une course : son `block_id`, ou à défaut sa ligne — une course que le GTFS ne
	 * rattache à aucune voiture tient au moins le véhicule sur sa ligne.
	 */
	const voitureOf = (trip: GtfsRealtime.transit_realtime.ITripDescriptor) =>
		blockOf(trip.tripId ?? "") ?? `ligne ${trip.routeId}`;

	return {
		/**
		 * Passe une capture du flux au verrou, et en remanie les positions en place. Ne l'appeler qu'avec
		 * une capture effectivement reçue : c'est elle qui fait courir, ou interrompt, la confirmation.
		 */
		apply(positions: Iterable<GtfsRealtime.transit_realtime.IVehiclePosition>, nowSeconds: number): void {
			const seen = new Set<string>();

			for (const vehicle of positions) {
				const vehicleId = vehicle.vehicle?.id;
				if (!vehicleId) continue;
				seen.add(vehicleId);

				const lock = locks.get(vehicleId);
				const trip = vehicle.trip;
				if (!trip?.tripId || !trip.routeId) {
					if (lock !== undefined) {
						lock.pending = undefined;
						lock.rejectedTripId = undefined;
					}
					continue;
				}

				const voiture = voitureOf(trip);
				const accept = () => locks.set(vehicleId, { trip: { ...trip }, voiture, claimedAt: nowSeconds });

				if (lock === undefined || nowSeconds - lock.claimedAt > RELAYED_BLOCK_LOCK_MEMORY || lock.voiture === voiture) {
					accept();
					continue;
				}

				const pending = lock.pending?.voiture === voiture ? lock.pending : { voiture, since: nowSeconds };
				if (nowSeconds - pending.since >= RELAYED_BLOCK_CHANGE_CONFIRMATION) {
					console.log(
						`\t⇄ ${vehicleId.padEnd(8, " ")}  ${trip.routeId.padEnd(10, " ")} — change de voiture après ${Math.round((nowSeconds - pending.since) / 60)} min : ${lock.voiture} → ${voiture}.`,
					);
					accept();
					continue;
				}

				console.warn(
					`\t✘ ${vehicleId.padEnd(8, " ")}  ${trip.routeId.padEnd(10, " ")} — tenu par ${lock.voiture} (${lock.trip.routeId}), course ${trip.tripId} de ${voiture} annoncée depuis ${Math.floor((nowSeconds - pending.since) / 60)} min.`,
				);
				lock.pending = pending;
				lock.claimedAt = nowSeconds;
				lock.rejectedTripId = trip.tripId;
				vehicle.trip = { ...lock.trip };
				vehicle.stopId = undefined;
				vehicle.currentStopSequence = undefined;
				vehicle.currentStatus = undefined;
			}

			// Absent de la capture : l'annonce n'est plus tenue sans interruption.
			for (const [vehicleId, lock] of locks) {
				if (nowSeconds - lock.claimedAt > RELAYED_BLOCK_LOCK_MEMORY) locks.delete(vehicleId);
				else if (!seen.has(vehicleId)) {
					lock.pending = undefined;
					lock.rejectedTripId = undefined;
				}
			}
		},

		/**
		 * Vrai si la course a été écartée pour ce véhicule à la dernière capture : ses trip updates ne
		 * doivent pas le nommer davantage que ses positions.
		 */
		rejects(vehicleId: string, tripId: string): boolean {
			return locks.get(vehicleId)?.rejectedTripId === tripId;
		},
	};
}
