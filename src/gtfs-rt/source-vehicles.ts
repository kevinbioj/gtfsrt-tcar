import type GtfsRealtime from "gtfs-realtime-bindings";

/**
 * Le numéro de parc d'un identifiant de véhicule du SAE, « 6232 », ou `undefined` s'il n'en porte
 * pas. Le flux des positions l'écrit « TCAR:TCAR:Vehicle::6232:LOC », le SIRI-Lite et l'ancien format
 * « TCAR:Vehicle::6232:LOC » : seul ce qui suit « Vehicle:: » est sûr.
 */
export function sourceVehicleId(id: string | null | undefined): string | undefined {
	return id?.match(/Vehicle::([^:]+)/)?.[1] || undefined;
}

/**
 * Les relevés du flux des positions, un par véhicule, au format qu'attend le reste du relevé.
 *
 * Le flux suit la table du SAE, une entité par course (« VM:TCAR:<course> ») :
 *
 *  - un véhicule y figure sous chaque course qu'il porte encore — celle qu'il vient d'achever, dont
 *    l'horodatage est resté celui de son dernier relevé, et celle qu'il entame. On garde la plus
 *    fraîchement relevée et, à fraîcheur égale, la moins avancée, c'est-à-dire celle qui commence —
 *    la règle du SIRI-Lite (cf. `selectCurrentJourneys`) ;
 *  - une course que le SAE prête à deux véhicules n'y sort qu'une fois, sous l'un ou l'autre selon le
 *    relevé : l'autre en est absent ce tour-ci, et le registre garde ce qu'on en savait (cf.
 *    `useVehicleRegistry`). Qui des deux la tient vraiment, le relevé le tranche (cf. `heldBy`) ;
 *  - le sens y est numéroté à partir de 1, comme dans le SIRI-Lite, et non à partir de 0 comme dans
 *    le GTFS. Il est ramené ici à celui du GTFS ; un relevé qui n'en donne pas garde le sens 0.
 */
export function currentVehicleRecords(
	feed: GtfsRealtime.transit_realtime.IFeedMessage,
): GtfsRealtime.transit_realtime.IVehiclePosition[] {
	const current = new Map<string, GtfsRealtime.transit_realtime.IVehiclePosition>();

	for (const { vehicle } of feed.entity ?? []) {
		const vehicleId = sourceVehicleId(vehicle?.vehicle?.id);
		if (vehicleId === undefined || !vehicle) continue;

		const previous = current.get(vehicleId);
		if (previous === undefined || outranks(vehicle, previous)) current.set(vehicleId, vehicle);
	}

	return [...current.values()].map((vehicle) => {
		const directionId = vehicle.trip?.directionId;
		if (!vehicle.trip || typeof directionId !== "number" || directionId < 1) return vehicle;
		return { ...vehicle, trip: { ...vehicle.trip, directionId: directionId - 1 } };
	});
}

function outranks(
	vehicle: GtfsRealtime.transit_realtime.IVehiclePosition,
	previous: GtfsRealtime.transit_realtime.IVehiclePosition,
): boolean {
	const timestamp = Number(vehicle.timestamp ?? 0);
	const previousTimestamp = Number(previous.timestamp ?? 0);
	if (timestamp !== previousTimestamp) return timestamp > previousTimestamp;
	return (vehicle.currentStopSequence ?? 0) < (previous.currentStopSequence ?? 0);
}
