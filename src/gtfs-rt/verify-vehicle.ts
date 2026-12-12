import { DEPOT_DESTINATIONS, DESTINATION_STOPS, LINE_DESTINATIONS, PULL_OUT_DESTINATIONS } from "../config.js";
import { normalizeStopName, type StaticGtfs } from "./use-static-gtfs.js";
import type { VerifiedVehicle } from "./use-verification-feed.js";

/** Ce que le flux source annonce d'un véhicule, réduit à ce que la vérification examine. */
export type ObservedVehicle = {
	/** Ligne au format du GTFS publié (« TCAR:92 »), telle que la source l'écrit. */
	routeId: string;
	/** Numéro de ligne seul (« 92 »), clé de {@link LINE_DESTINATIONS}. */
	lineId: string;
	directionId: number;
};

/** Ce qui a confirmé le véhicule : le flux de vérification, la girouette à défaut, ou les deux. */
export type VerifiedBy = "feed" | "destination" | "both";

export type Verification =
	| { valid: true; by: VerifiedBy }
	| {
			valid: false;
			/** La ligne et le sens du flux de vérification, `undefined` s'il ignore le véhicule. */
			verified: { routeId: string; directionId: number } | undefined;
			/** La girouette relevée, chaîne vide si l'instantané SAE ignore le véhicule. */
			destinationName: string;
			/**
			 * La ligne sur laquelle le véhicule est verrouillé, quand c'est le verrou seul qui écarte
			 * l'annonce : la girouette, elle, l'aurait laissée passer (cf. `useLineLocks`).
			 */
			lockedRouteId?: string;
	  };

/**
 * Vrai si le véhicule affiche un retour au dépôt. Le SAE continue de lui prêter une course, mais
 * elle ne mène plus personne nulle part : rien de ce qu'il en dit n'a à être republié.
 */
export function isDepotDestination(destinationName: string): boolean {
	if (!destinationName) return false;

	const wanted = normalizeStopName(destinationName);
	return wanted !== "" && DEPOT_DESTINATIONS.some((name) => normalizeStopName(name) === wanted);
}

/**
 * Confronte la ligne et le sens qu'annonce le flux source à deux sources indépendantes, dans cet
 * ordre :
 *
 *  1. le **flux de vérification** (Astuce), qui porte la ligne et le sens réels du véhicule. Dès
 *     qu'il en a un relevé frais, il tranche seul : la ligne et le sens qu'il donne font foi, et
 *     aucune girouette ne rattrape le véhicule qu'il dément ;
 *  2. la **girouette** de l'instantané SAE, qui ne décide qu'à défaut — flux muet sur ce véhicule,
 *     ou relevé périmé. Elle est confrontée aux destinations déclarées de la ligne annoncée : une
 *     destination qui lui appartient vaut confirmation, faute de mieux.
 *
 *     Faute de mieux seulement : une destination que deux lignes partagent ne les départage pas
 *     (« Mont aux Malades », T1 comme T5). Le **verrou de ligne** tranche alors : un véhicule
 *     verrouillé sur une autre ligne que celle qu'annonce la source y reste, quand bien même la
 *     girouette irait aux deux. Il n'est passé que verrou fait — c'est-à-dire tant que la girouette
 *     appartient encore à la ligne verrouillée (cf. `useLineLocks`).
 *
 * Sans aucune des deux, le véhicule n'est pas publiable : rien ne confirme ce que la source annonce.
 *
 * `verified` est `undefined` quand le flux ignore le véhicule ou que son relevé est périmé — les
 * deux revenant au même ; `destinationName` est vide dans les mêmes cas. Ces deux filtres sont
 * appliqués par l'appelant.
 */
export function verifyVehicle(
	observed: ObservedVehicle,
	verified: VerifiedVehicle | undefined,
	destinationName: string,
	lockedRouteId: string | undefined,
): Verification {
	const destinationMatches = isDeclaredDestination(observed.lineId, destinationName);

	// Le flux de vérification tranche avant tout le reste : quand il situe le véhicule sur une autre
	// ligne ou dans l'autre sens, rien ne le rattrape — pas même une girouette propre à la ligne.
	if (verified !== undefined) {
		if (verified.routeId !== observed.routeId || verified.directionId !== observed.directionId) {
			return {
				valid: false,
				verified: { routeId: verified.routeId, directionId: verified.directionId },
				destinationName,
			};
		}

		return { valid: true, by: destinationMatches ? "both" : "feed" };
	}

	// Muet sur ce véhicule, il laisse la girouette décider.
	if (!destinationMatches) return { valid: false, verified: undefined, destinationName };

	// La girouette appartient aussi à la ligne verrouillée — le verrou serait tombé sinon : elle ne
	// départage pas les deux lignes, et le véhicule reste sur celle où on l'a laissé.
	if (lockedRouteId !== undefined && lockedRouteId !== observed.routeId) {
		return { valid: false, verified: undefined, destinationName, lockedRouteId };
	}

	return { valid: true, by: "destination" };
}

/**
 * Vrai si la girouette figure parmi les destinations déclarées de sa ligne. Une ligne absente de la
 * table n'en a aucune : rien n'y est reconnu. C'est aussi ce qui tient le verrou de ligne (cf.
 * `useLineLocks`).
 */
export function isDeclaredDestination(lineId: string, destinationName: string): boolean {
	const destinations = LINE_DESTINATIONS.get(lineId);
	if (destinations === undefined) return false;

	const wanted = normalizeStopName(destinationName);
	if (!wanted) return false;

	return destinations.some((name) => normalizeStopName(name) === wanted);
}

/**
 * Le quai qu'impose la destination du SAE aux courses de cette ligne et de ce sens (cf.
 * {@link DESTINATION_STOPS}), ou `undefined` quand elle ne les départage pas : ligne ou sens absents
 * de la table, destination qui n'y figure pas, girouette inconnue ou absente.
 */
export function destinationStop(routeId: string, directionId: number, destinationName: string): string | undefined {
	const wanted = normalizeStopName(destinationName);
	if (!wanted) return undefined;

	return DESTINATION_STOPS.find((entry) => entry.routeId === routeId && entry.directionId === directionId)?.stops.find(
		({ destinations }) => destinations.some((name) => normalizeStopName(name) === wanted),
	)?.stopId;
}

/**
 * Vrai si la course ne dessert pas le quai qu'impose la destination du SAE : le métro affiché vers
 * Technopôle sur une course vers Georges Braque, ou vers « Boulingrin C » sur une course qui arrive au
 * quai B. Vrai aussi pour une girouette de mise en ligne sur une course de l'autre sens : le métro
 * affiché vers Europe sur une course vers Boulingrin (cf. {@link PULL_OUT_DESTINATIONS}). Faux quand la
 * destination ne départage rien (cf. {@link destinationStop}), et pour une course
 * que le GTFS ne décrit pas : rien ne permet alors de la dire fausse.
 */
export function contradictsDestination(gtfs: StaticGtfs, tripId: string, destinationName: string): boolean {
	const meta = gtfs.trips.get(tripId);
	const stops = gtfs.tripStopSequences.get(tripId);
	if (meta === undefined || stops === undefined) return false;

	// Girouette de mise en ligne sur une course de l'autre sens : le véhicule sort du dépôt vers le départ
	// de la sienne, la course prêtée n'est que celle dont il emprunte le tracé.
	const pullOut = pullOutDestination(meta.routeId, destinationName);
	if (pullOut !== undefined && pullOut.directionId !== meta.directionId) return true;

	const required = destinationStop(meta.routeId, meta.directionId, destinationName);
	return required !== undefined && !stops.some(({ stopId }) => stopId === required);
}

/**
 * La mise en ligne qu'annonce cette girouette sur cette ligne (cf. {@link PULL_OUT_DESTINATIONS}) :
 * le sens et le premier arrêt de la course vers laquelle le véhicule sort du dépôt. `undefined` pour
 * toute autre girouette, et sans girouette.
 */
export function pullOutDestination(
	routeId: string,
	destinationName: string,
): { directionId: number; originStopId: string } | undefined {
	const wanted = normalizeStopName(destinationName);
	if (!wanted) return undefined;

	const entry = PULL_OUT_DESTINATIONS.find(
		(candidate) => candidate.routeId === routeId && normalizeStopName(candidate.destination) === wanted,
	);
	return entry === undefined ? undefined : { directionId: entry.directionId, originStopId: entry.originStopId };
}
