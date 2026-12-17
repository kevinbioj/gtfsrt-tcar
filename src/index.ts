import { serve } from "@hono/node-server";
import GtfsRealtime from "gtfs-realtime-bindings";
import { type Context, Hono } from "hono";
import { rateLimiter } from "hono-rate-limiter";
import { loadCache } from "./ai/analyze-alert.js";
import {
	ADMIN_PASSWORD,
	ADMIN_USERNAME,
	ALERT_CACHE_PATH,
	ALERTS_POLL_INTERVAL,
	BLOCK_CHANGE_CONFIRMATION,
	DEPARTURE_CONFIRMATION,
	DESTINATION_RECALIBRATION,
	DETOURS_DB_PATH,
	FEED_FETCH_TIMEOUT,
	GTFS_CHECK_INTERVAL,
	HANDOVER_MAX_LAYOVER,
	HANDOVER_SILENCE,
	HANDOVER_TERMINI,
	HISTORY_DB_PATH,
	LEGACY_BACKFILLED_STOPS,
	LEGACY_GTFS_URL,
	LEGACY_TAKEOVER_DELAY,
	LEGACY_TRIP_STALENESS,
	LEGACY_TRIP_UPDATES_URL,
	LINE_CARTRIDGES_INTERVAL,
	LINE_CARTRIDGES_URL,
	MAX_SHAPE_OFFSET,
	MISSED_TRIP_FEED_STALENESS,
	OFF_ROUTE_LIMIT,
	ORIGIN_RADIUS,
	PORT,
	PREFERRED_POSITION_STALENESS,
	PREMATURE_CLAIM_LEAD,
	PULL_OUT_ATTACHMENT,
	REALTIME_LINES,
	RELAYED_NETWORKS,
	ROAD_GRAPH_PATH,
	RUN_OVER_MARGIN,
	SERVICE_ALERTS_URL,
	STATE_CACHE_PATH,
	STATIC_GTFS_URL,
	STOP_TIME_RETENTION,
	STOPPED_AT_RADIUS,
	TRIP_UPDATES_INTERVAL,
	TRIP_UPDATES_URL,
	UNDEPARTED_RADIUS,
	VEHICLE_MEMORY_DURATION,
	VEHICLE_MONITORING_INTERVAL,
	VEHICLE_MONITORING_URL,
	VEHICLE_POSITIONS_INTERVAL,
	VEHICLE_POSITIONS_URL,
	VEHICLE_STALENESS,
	VEHICLE_TIMELINE_DB_PATH,
	VEHICLES_INTERVAL,
	VEHICLES_URL,
	VERIFICATION_FEED_URL,
	VERIFICATION_STALENESS,
	VOITURE_CREW_MEMORY,
} from "./config.js";
import { adminRoutes } from "./detours/admin.js";
import { buildDetourEntities } from "./detours/build-entities.js";
import { detouredRun } from "./detours/itinerary.js";
import { useLineCartridges } from "./detours/line-cartridges.js";
import { useModificationIndex } from "./detours/modifications.js";
import {
	type AlertSettings,
	canonicalImpact,
	type ImpactEntity,
	impactKey,
	informedEntities,
	useDetourStore,
} from "./detours/store.js";
import { handleRequest } from "./gtfs-rt/handle-request.js";
import {
	resolveNearestRun,
	resolveServiceRun,
	type ServiceDay,
	type ServiceRun,
	scheduledTripUpdates,
	serviceDays,
	tripRun,
} from "./gtfs-rt/scheduled-trips.js";
import { currentVehicleRecords, sourceVehicleId } from "./gtfs-rt/source-vehicles.js";
import { useChangeTracker } from "./gtfs-rt/track-changes.js";
import { legacyTripUpdate, matchLegacyTrip, useLegacyGtfs } from "./gtfs-rt/use-legacy-gtfs.js";
import { useLineLocks } from "./gtfs-rt/use-line-locks.js";
import { deviatesFromSchedule, type MissedTrip, splitRun, useMissedTrips } from "./gtfs-rt/use-missed-trips.js";
import { type Movement, type PositionSource, useMovementTracker } from "./gtfs-rt/use-movement-tracker.js";
import { useRealtimeStore } from "./gtfs-rt/use-realtime-store.js";
import { useRelayedNetworks } from "./gtfs-rt/use-relayed-networks.js";
import {
	type AlertEntity,
	alertSourceKey,
	applySkippedStops,
	customPublishedPeriods,
	declareCancelled,
	declareNoRealtime,
	hasSkippedStops,
	imageMediaType,
	isCancelled,
	publishedPeriods,
	republishedAlertId,
	useServiceAlerts,
} from "./gtfs-rt/use-service-alerts.js";
import { useServiceHistory, type VehicleObservation } from "./gtfs-rt/use-service-history.js";
import { canonicalStopId, sourceStopId, startTimeOf, type TripStop, useStaticGtfs } from "./gtfs-rt/use-static-gtfs.js";
import { type RememberedStopTime, useStopTimeMemory } from "./gtfs-rt/use-stop-time-memory.js";
import { useVehicleFleet } from "./gtfs-rt/use-vehicle-fleet.js";
import { useVehicleLocator, type VehicleLocation } from "./gtfs-rt/use-vehicle-locator.js";
import { useVehicleMonitoring } from "./gtfs-rt/use-vehicle-monitoring.js";
import { awaitsDeparture, useVehicleRegistry } from "./gtfs-rt/use-vehicle-registry.js";
import { type TimelineRecord, useVehicleTimeline } from "./gtfs-rt/use-vehicle-timeline.js";
import { useVerificationFeed, type VerifiedVehicle } from "./gtfs-rt/use-verification-feed.js";
import {
	contradictsDestination,
	destinationStop,
	isDepotDestination,
	pullOutDestination,
	verifyVehicle,
} from "./gtfs-rt/verify-vehicle.js";
import { useRoadGraph } from "./routing/road-graph.js";
import { loadState, saveState } from "./state-cache.js";
import { haversine, projectOnShape } from "./utils/geometry.js";
import { entityNetwork, HOME_NETWORK, networkOf } from "./utils/network.js";
import { useVehicleOccupancyStatuses } from "./utils/use-vehicle-occupancy-status.js";

// Charge un fichier .env s'il existe (clé ANTHROPIC_API_KEY notamment).
try {
	process.loadEnvFile();
} catch {
	// pas de .env → on s'appuie sur les variables d'environnement du système
}

console.log(` ,----.,--------.,------.,---.        ,------.,--------. ,--------.,-----.  ,---.  ,------.
'  .-./'--.  .--'|  .---'   .-',-----.|  .--. '--.  .--' '--.  .--'  .--./ /  O  \\ |  .--. '
|  | .---.|  |   |  \`--,\`.  \`-.'-----'|  '--'.'  |  |       |  |  |  |    |  .-.  ||  '--'.'
'  '--'  ||  |   |  |\`  .-'    |      |  |\\  \\   |  |       |  |  '  '--'\\|  | |  ||  |\\  \\
 \`------' \`--'   \`--'   \`-----'       \`--' '--'  \`--'       \`--'   \`-----'\`--' \`--'\`--' '--'`);

// Ce que le producteur savait à son dernier arrêt : sans lui, un redémarrage se verrait dans le feed
// (cf. `loadState`). Il est relu quel que soit son âge — un véhicule peut reparaître des heures après
// son dernier relevé, et c'est sa dernière position connue qui dit alors d'où il repart.
// `undefined` quand il n'y a rien à relire.
const restored = loadState(STATE_CACHE_PATH, Math.floor(Date.now() / 1000));

const store = useRealtimeStore();
/**
 * La date de dernière modification de chaque flux, réseau par réseau, sous « flux:réseau » : celle que
 * portent `header.timestamp` et `Last-Modified`. Les trip updates et les infos trafic se datent à leur
 * relevé (cf. `stampTripUpdates`, `stampAlerts`) ; les positions à la requête, car un véhicule sort du
 * feed en vieillissant, sans attendre de relevé (cf. `positionsModifiedAt`).
 */
const changes = useChangeTracker();

/** Quand chaque flux a été réassemblé pour la dernière fois, en secondes epoch : ce que l'administration affiche. */
const feedGeneratedAt = {
	serviceAlerts: null as number | null,
	tripModifications: null as number | null,
	tripUpdates: null as number | null,
};
/**
 * Course et journée de service (cf. `tripRun`) → dernière mise à jour que le flux SAE en a publiée, en
 * secondes epoch. Elle survit aux relevés : c'est elle qui dit quand l'ancien GTFS-RT peut reprendre
 * une course que le SAE a cessé de tenir à jour (cf. {@link LEGACY_TAKEOVER_DELAY}).
 */
const sourceTripUpdatedAt = new Map<string, number>();
/** Les horaires que les sources ont annoncés, rendus aux arrêts qu'elles retirent (cf. `backfillStops`). */
const stopTimeMemory = useStopTimeMemory(restored?.stopTimes);
const registry = useVehicleRegistry(restored?.vehicles);
// La ligne où chaque véhicule a été publié, et dont il ne bouge plus tant que sa girouette lui
// appartient : la girouette seule ne départage pas deux lignes qui partagent une destination.
const lineLocks = useLineLocks(restored?.lineLocks);
const movementTracker = useMovementTracker(restored?.movements);
/**
 * Véhicule → dernière course (cf. `tripRun`) que la source lui a prêtée et que la vérification a
 * confirmée, qu'elle ait été publiée ou non — y compris celle d'une autre voiture qu'on ne lui croit
 * pas encore. C'est elle qui dit si un véhicule publié sur une course la réclame encore, quand un autre
 * la réclame à son tour (cf. `poll`).
 */
const announcedRuns = new Map<string, string>();
/**
 * Véhicule → l'autre voiture (cf. `voitureOf`) sur laquelle la source l'annonce sans interruption,
 * depuis quand, en secondes epoch, et si elle l'y a annoncé à quai au premier arrêt de la course :
 * c'est ce qui dit quand on l'y croit (cf. {@link BLOCK_CHANGE_CONFIRMATION}, {@link ORIGIN_RADIUS}).
 */
const blockChanges = new Map<
	string,
	{ voiture: string; since: number; seenAtOrigin: boolean; departedAt: number | undefined }
>();
/**
 * Véhicule → dernière course qu'on lui a publiée, et sa journée. Elle lui survit : le registre la lui
 * retire une fois finie (cf. {@link RUN_OVER_MARGIN}), mais sa voiture reste la sienne tant qu'il patiente
 * au quai d'où elle repart (cf. `voitureContinuation`).
 */
const lastRuns = new Map<string, ServiceRun>();
/**
 * Voiture (cf. `voitureOf`) → véhicule → dernière fois qu'on l'y a vu publié, en secondes epoch, depuis
 * moins de {@link VOITURE_CREW_MEMORY}. C'est ce qui dit si une voiture roule, et si celle qu'un bus
 * quitte est reprise par un autre (cf. `hasCrew`).
 */
const voitureCrews = new Map<string, Map<string, number>>();
/**
 * Véhicule → date la plus récente à laquelle une source l'a relevé, en secondes epoch : c'est son
 * silence qui dit qu'elle l'a perdu (cf. {@link HANDOVER_SILENCE}). La plus récente jamais vue, et non
 * celle du relevé en cours : le SAE ressort par moments de vieux relevés.
 */
const sourceSeenAt = new Map<string, number>();
/**
 * Véhicule → date du plus récent relevé que le SAE en a donné, en secondes epoch. Un relevé plus
 * ancien est un reliquat : le SAE garde, à côté de la course en cours, des entités figées à leur
 * dernier relevé — course achevée, course d'une autre voiture. Quand la course en cours sort sous un
 * autre véhicule, ou manque au relevé, c'est l'une d'elles qui reste la plus fraîche, et la relayer
 * ramène le véhicule en arrière avec sa vieille date. Mesuré le 2026-12-03 : 183 fois en 30 min sur
 * 60 véhicules, 307 m de recul en médiane (jusqu'à 4,3 km) ; le bon relevé revient 20 s plus tard.
 *
 * Tenue à part de {@link sourceSeenAt}, qui mêle les dates des autres flux : seule une date du SAE
 * périme un relevé du SAE. Reprise du cache d'état au démarrage (cf. `loadState`) : vide, elle laissait
 * passer au premier relevé l'entité figée d'un véhicule dont la course en cours manquait — le
 * 2026-12-03, au déploiement de 21:18, le 6520 est revenu de deux minutes en arrière, à Martainville.
 */
const freshestSaeRecord = new Map<string, number>(restored?.freshestSaeRecords);
/**
 * Véhicule perdu à quai qu'on a soi-même basculé sur la course suivante de sa voiture (cf.
 * `handOverAtTerminus`) → date de son dernier relevé, en secondes epoch. Ce que la source en dit
 * jusque-là — le relevé qu'elle republie tel quel, sur la course achevée — n'a plus rien à apprendre :
 * seul un relevé plus récent le lui rend.
 */
const handovers = new Map<string, number>();
/**
 * Véhicule → course de mise en ligne qu'on lui a soi-même attribuée d'après sa girouette, et sa journée
 * (cf. {@link PULL_OUT_DESTINATIONS}). Le SAE ne la lui annonce jamais, et le perd souvent en route : la
 * course lui est gardée jusqu'à son arrivée (cf. `holdUntil`), contre les annonces de l'autre sens.
 */
const pullOuts = new Map<string, ServiceRun>();
/**
 * Véhicule arrivé au terminus de substitution d'une course déviée → la course achevée (`from`), et la
 * suivante de sa voiture sur laquelle on l'a soi-même basculé (`to`), cf. `detourTerminusRelay`.
 *
 * Une déviation qui supprime le terminus d'une ligne prive le SAE de son repère : il rattache la course
 * suivante au passage du véhicule à ce terminus (MonitoredStop), qui n'arrive jamais. Il lui laisse donc
 * la course achevée tout le trajet retour. Le 2026-12-17, la déviation du T1 par les boulevards fait
 * terminer les courses vers le CHU à Saint-Hilaire. Le 6522, arrivé là à 13:16 sur la 5038, est reparti
 * sur la 4442 de 13:17. Le SAE lui a laissé la 5038, publiée à rebours jusqu'à son arrivée + 15 min,
 * puis plus aucune course.
 *
 * Tant que la source lui annonce `from`, on publie donc `to`, jusqu'à l'arrivée de `to`.
 */
const detourRelays = new Map<string, { from: ServiceRun; to: ServiceRun }>();
/**
 * Véhicule → empreinte de la position figée que le SAE lui prête sur une course pas encore entamée,
 * qu'on refuse tant qu'elle ne change pas (cf. `strayedFromOrigin`).
 *
 * Au terminus, le SAE ouvre la course suivante du véhicule avant d'en recevoir le moindre relevé (le
 * SIRI-Lite la dit `IsMonitored: false`) et lui prête une position prise bien plus tôt, en route sur la
 * course qui s'achève, qu'il réhorodate à chaque lot. Plus fraîche en date que le dernier vrai relevé,
 * au quai, elle n'est pas écartée par {@link freshestSaeRecord} : le véhicule semble parti, puis
 * « recule » au quai quand le SAE le retrouve. Vu le 2026-12-03 : le 5412 (T1), arrivé au CHU Charles
 * Nicolle à 21:06, montré à Belges, 2,2 km plus loin sur sa course suivante, de 21:07 à 21:13.
 */
const undepartedSnapshots = new Map<string, string>();
const vehicleOccupancyStatuses = useVehicleOccupancyStatuses();
const vehicleFleet = await useVehicleFleet(VEHICLES_URL, VEHICLES_INTERVAL);

const verificationFeed = await useVerificationFeed(VERIFICATION_FEED_URL);

loadCache(ALERT_CACHE_PATH);
const vehicleMonitoring = await useVehicleMonitoring(VEHICLE_MONITORING_URL, VEHICLE_MONITORING_INTERVAL);
const staticGtfs = await useStaticGtfs(STATIC_GTFS_URL, GTFS_CHECK_INTERVAL);
// Le locator lit `staticGtfs.data` à chaque appel : il suit donc les rechargements du GTFS de
// lui-même, sans avoir à s'y réabonner. Il en va de même des itinéraires déviés, que chaque
// reconstruction des déviations remplace (cf. `rebuildDetourEntities`).
const vehicleLocator = useVehicleLocator(staticGtfs, () => store.detourItineraries, restored?.locations);
// Le GTFS dont le flux de vérification tire ses identifiants de course, pour les rapporter au GTFS
// publié (cf. `matchLegacyTrip`).
const legacyGtfs = await useLegacyGtfs(LEGACY_GTFS_URL, GTFS_CHECK_INTERVAL);
const detourStore = useDetourStore(DETOURS_DB_PATH);
// Les modifications se rebâtissent à chaque relevé d'infos trafic, et après chaque saisie : c'est
// ce qui tient à jour celles qui valent, et les arrêts à sauter — ceux que l'IA lit comme ceux des
// déviations. Le premier relevé attend le réseau, l'index est donc là avant lui — les modifications ne
// dépendent pas du flux, et n'ont pas à disparaître de l'interface tant qu'il n'a pas répondu.
const serviceAlerts = useServiceAlerts(SERVICE_ALERTS_URL, ALERTS_POLL_INTERVAL, staticGtfs, {
	onPublished: () => stampAlerts(),
	onAnalyzed: () => {
		modificationIndex.reindex();
		stampAlerts();
	},
});
const modificationIndex = useModificationIndex(detourStore, staticGtfs, () => serviceAlerts.alerts);
// Les courses TCAR qui ne circulent pas faute de matériel, publiées supprimées (cf. `useMissedTrips`).
// Ce qu'il en savait au dernier arrêt lui revient : le SAE ne redira pas ce qu'il a cessé de publier.
const missedTrips = useMissedTrips(staticGtfs, restored?.missedTrips);
// L'historique des voitures : chaque journée telle que le GTFS la prévoyait, et ce qu'il est advenu de
// ses courses (cf. `useServiceHistory`). La journée se planifie dès maintenant : l'interface la montre
// avant même le premier relevé.
const serviceHistory = useServiceHistory(HISTORY_DB_PATH, staticGtfs);
serviceHistory.plan(Math.floor(Date.now() / 1000));
// La timeline des véhicules : chaque position publiée, et ce qu'on publiait alors du véhicule (cf.
// `useVehicleTimeline`).
const vehicleTimeline = useVehicleTimeline(VEHICLE_TIMELINE_DB_PATH);
// Sa présence est constatée ici, ses octets ne seront lus qu'au premier accrochage.
const roadGraph = useRoadGraph(ROAD_GRAPH_PATH);
// Rien qu'une affaire d'affichage : on ne l'attend pas, l'interface s'en passe le temps qu'il arrive.
const lineCartridges = useLineCartridges(LINE_CARTRIDGES_URL, LINE_CARTRIDGES_INTERVAL);
// TAE et TNI : relayés tels quels, sans rien de la vérification qui s'applique à TCAR — hormis le
// verrou de voiture de TAE (cf. `useRelayedBlockLocks`).
// La ligne et le sens d'une course se lisent dans le GTFS d'abord : la source ne donne pas toujours le sens,
// dont dépend le quai d'un arrêt éclaté.
const relayedNetworks = useRelayedNetworks(
	RELAYED_NETWORKS,
	(stopId, trip, stopSequence) => {
		const meta = trip?.tripId ? staticGtfs.data.trips.get(trip.tripId) : undefined;
		return canonicalStopId(staticGtfs.data, stopId, {
			routeId: meta?.routeId ?? trip?.routeId ?? undefined,
			directionId: meta?.directionId ?? trip?.directionId ?? undefined,
			tripId: trip?.tripId ?? undefined,
			stopSequence: stopSequence ?? undefined,
		});
	},
	(tripId) => startTimeOf(staticGtfs.data, tripId),
	(tripId) => staticGtfs.data.trips.get(tripId)?.blockId || undefined,
);

const hono = new Hono();

const limiter = rateLimiter({
	windowMs: 5_000,
	limit: 5,
	keyGenerator: (c) => `${c.req.header("CF-Connecting-IP")}_${c.req.method}_${c.req.path}`,
	handler: (c) => c.json({ code: 429, message: "Too many requests, please try again later." }, 429),
});

// Le limiteur ne couvre que les endpoints publics. L'interface d'administration est protégée par son
// authentification, et son usage normal — la page, deux appels d'API, un enregistrement — dépasserait
// d'emblée un quota taillé pour des consommateurs de feed. Sa clé est de surcroît l'en-tête que pose
// Cloudflare : en accès direct, tous les clients la partageraient.
hono.use(async (c, next) => (c.req.path.startsWith("/admin") ? next() : limiter(c, next)));

if (ADMIN_USERNAME && ADMIN_PASSWORD) {
	hono.route(
		"/admin",
		adminRoutes({
			username: ADMIN_USERNAME,
			password: ADMIN_PASSWORD,
			store: detourStore,
			gtfs: staticGtfs,
			modificationIndex,
			roadGraph,
			cartridges: lineCartridges,
			receivedAlert: (alertNumber) =>
				serviceAlerts.entities.find((alert) => alert.alertNumber === alertNumber)?.entity.alert ?? undefined,
			feedStatus: () => ({
				serviceAlerts: {
					generatedAt: feedGeneratedAt.serviceAlerts,
					modifiedAt: modifiedAt("service-alerts", ALL_NETWORKS),
				},
				tripModifications: { generatedAt: feedGeneratedAt.tripModifications, modifiedAt: null },
				tripUpdates: { generatedAt: feedGeneratedAt.tripUpdates, modifiedAt: modifiedAt("trip-updates", ALL_NETWORKS) },
				gtfsImportedAt: Math.floor(staticGtfs.importedAt.epochMilliseconds / 1000),
			}),
			rebuild: () => {
				rebuildDetourEntities();
				stampTripUpdates();
				// Publier ou dépublier une info trafic, ou en saisir les périodes, change aussi ce que le flux d'alertes republie.
				stampAlerts();
				// Une dépublication programmée a pu être saisie, déplacée ou retirée.
				scheduleUnpublication();
			},
			missedTrips,
			history: serviceHistory,
			vehicleTimeline,
			refreshTripUpdates: () => void refreshTripUpdates(),
		}),
	);
	console.log("➔ Detour administration mounted on /admin.");
} else {
	console.warn("✘ ADMIN_USERNAME/ADMIN_PASSWORD missing — detour administration not mounted.");
}

/** Tous les réseaux que le feed sait publier : TCAR, puis les réseaux relayés. */
const ALL_NETWORKS: ReadonlySet<string> = new Set([HOME_NETWORK, ...RELAYED_NETWORKS.map(({ provider }) => provider)]);

/**
 * Un interrupteur de la requête : `1` l'allume, `0` l'éteint. Absent — ou toute autre valeur —, il
 * garde sa position par défaut.
 */
const flag = (c: Context, name: string, fallback: boolean): boolean => {
	const value = c.req.query(name);
	return value === "1" ? true : value === "0" ? false : fallback;
};

/**
 * Les réseaux que la requête demande, un interrupteur chacun à son nom en minuscules : `tcar`, `tae`,
 * `tni`. Seul TCAR est allumé par défaut. Ce choix vaut pour tout ce que le feed publie — positions,
 * trip updates, modifications et infos trafic.
 */
const requestedNetworks = (c: Context): ReadonlySet<string> =>
	new Set([...ALL_NETWORKS].filter((network) => flag(c, network.toLowerCase(), network === HOME_NETWORK)));

/** Les entrées d'une table d'entités dont l'identifiant désigne l'un des réseaux (cf. `entityNetwork`). */
const ofNetworks = <T>(entries: Iterable<[string, T]>, networks: ReadonlySet<string>) =>
	new Map([...entries].filter(([id]) => networks.has(entityNetwork(id))));

/**
 * Les véhicules à émettre à cet instant : le registre écarte lui-même les relevés TCAR périmés, les
 * réseaux relayés les leurs. Leur accessibilité et leur immatriculation ne sont posées qu'ici, d'après
 * la course émise : une seule règle pour tous les réseaux, et rien à ajouter à ce que le registre retient.
 */
const publishedPositions = (networks: ReadonlySet<string>) => {
	const nowSeconds = Math.floor(Date.now() / 1000);
	return new Map(
		ofNetworks([...registry.publishable(nowSeconds), ...relayedNetworks.vehiclePositions(nowSeconds)], networks)
			.entries()
			.map(([id, position]) => [id, vehicleFleet.describe(position)]),
	);
};

/** Les trip updates à émettre, tous réseaux confondus dans le store (cf. `pollTripUpdates`). */
const publishedTripUpdates = (networks: ReadonlySet<string>) => ofNetworks(store.tripUpdates, networks);

/**
 * Les modifications à émettre. Un arrêt provisoire que désignent deux réseaux figure sous chacun : il
 * ne sort qu'une fois.
 */
const publishedDetourEntities = (networks: ReadonlySet<string>) => [
	...new Map(
		[...networks].flatMap((network) => store.detourEntities.get(network) ?? []).map((entity) => [entity.id, entity]),
	).values(),
];

/**
 * Les infos trafic à émettre : celles qui citent une ligne des réseaux demandés — celles du flux, puis
 * celles créées à la main. Elles ont leur propre endpoint, et la racine les reprend avec tout le reste ;
 * `/trip-updates` ne les porte pas — le `serviceAlertId` de ses modifications y cite alors une info
 * trafic absente, le champ ne valant que renvoi.
 */
const publishedAlerts = (networks: ReadonlySet<string>) => [
	...serviceAlerts.entities
		.filter((alert) => [...alertNetworks(alert.alertNumber, alert.networks)].some((network) => networks.has(network)))
		.flatMap((alert) => republished(alert)),
	...customAlertEntities()
		.filter(({ alertNumber }) => [...alertNetworks(alertNumber, new Set())].some((network) => networks.has(network)))
		.map(({ entity }) => entity),
];

/**
 * Les réseaux d'une info trafic : ceux de son impact réécrit s'il y en a un — on peut y avoir ajouté
 * une ligne d'un autre réseau —, `networks` sinon : ceux que le flux lui donne.
 */
function alertNetworks(alertNumber: string, networks: ReadonlySet<string>): ReadonlySet<string> {
	const impact = detourStore.alertSettings(alertNumber).impact;
	if (impact === null) return networks;
	return new Set(
		impact.entities.flatMap((entity) => {
			const network = entity.agencyId ?? networkOf(entity.routeId ?? entity.stopId ?? "");
			return network ? [network] : [];
		}),
	);
}

/**
 * Une info trafic telle qu'elle se republie : dépubliée, elle ne l'est pas du tout ; ses périodes
 * active, de communication et d'impact se déduisent de celles de l'analyse (cf. `publishedPeriods`), ou de
 * celles saisies s'il y en a — ce sont aussi elles qui décident de ce qu'elle active (cf.
 * `ResolvedAlert.periods`). Son texte, sa cause et son effet réécrits remplacent ceux du flux ;
 * l'analyse, elle, a lu le texte reçu.
 */
function republished({ alertNumber, entity, periods }: AlertEntity): GtfsRealtime.transit_realtime.IFeedEntity[] {
	const settings = detourStore.alertSettings(alertNumber);
	if (settings.hidden) return [];
	if (entity.alert == null) return [entity];

	const alert: GtfsRealtime.transit_realtime.IAlert = { ...entity.alert };
	Object.assign(
		alert,
		publishedPeriods(settings.periods ?? periods, entity.alert.communicationPeriod ?? [], Temporal.Now.instant()),
	);
	applySettings(alert, settings, receivedImpact(entity.alert));
	return [{ ...entity, alert }];
}

/**
 * Les infos trafic créées à la main et publiées, telles qu'elles sortent : tout ce qu'elles disent a
 * été saisi, et elles restent au feed tant qu'elles sont publiées (cf. `customPublishedPeriods`). Une
 * sans impact ne sort pas : GTFS-RT veut au moins une entité touchée — la publication l'exige déjà.
 * Une dont la dépublication programmée est échue ne sort plus, même dans l'instant qui précède celui où
 * elle se dépublie (cf. `scheduleUnpublication`).
 */
function customAlertEntities(): { alertNumber: string; entity: GtfsRealtime.transit_realtime.IFeedEntity }[] {
	const now = Temporal.Now.instant();
	const nowSeconds = Math.floor(now.epochMilliseconds / 1000);
	return [...modificationIndex.alerts.values()].flatMap((resolved) => {
		if (!resolved.custom || resolved.hidden || resolved.publishedAt === null) return [];
		if (resolved.unpublishAt !== null && resolved.unpublishAt <= nowSeconds) return [];
		const settings = detourStore.alertSettings(resolved.alertNumber);
		if (settings.impact === null || settings.impact.entities.length === 0) return [];

		const alert: GtfsRealtime.transit_realtime.IAlert = customPublishedPeriods(
			resolved.periods,
			resolved.publishedAt,
			resolved.unpublishAt,
			now,
		);
		applySettings(alert, settings, []);
		return [{ alertNumber: resolved.alertNumber, entity: { id: republishedAlertId(resolved.alertNumber), alert } }];
	});
}

/**
 * Pose sur une alerte ce qui s'en réécrit : son texte, sa cause, son effet, son lien, son image et son
 * impact. Un lien, une image ou un texte alternatif réécrits à vide retirent ceux du flux. Réécrit ou
 * non, l'impact sort sous sa forme canonique : une ligne citée dans tous ses sens n'y figure qu'une
 * fois, sans sens (cf. `canonicalImpact`).
 */
function applySettings(
	alert: GtfsRealtime.transit_realtime.IAlert,
	settings: AlertSettings,
	received: readonly ImpactEntity[],
) {
	const { headerText, descriptionText, cause, effect, url, imageUrl, imageAlternativeText } = settings.overrides;
	const Alert = GtfsRealtime.transit_realtime.Alert;
	const translated = (text: string) => ({ translation: [{ text, language: "fr" }] });
	if (headerText !== null) alert.headerText = translated(headerText);
	if (descriptionText !== null) alert.descriptionText = translated(descriptionText);
	if (cause !== null && cause in Alert.Cause) alert.cause = Alert.Cause[cause as keyof typeof Alert.Cause];
	if (effect !== null && effect in Alert.Effect) alert.effect = Alert.Effect[effect as keyof typeof Alert.Effect];
	if (url !== null) alert.url = url === "" ? null : translated(url);
	if (imageUrl !== null) {
		// La saisie l'a contrôlé : une image sans type connu n'a pas pu s'enregistrer.
		const mediaType = imageUrl === "" ? undefined : imageMediaType(imageUrl);
		alert.image = mediaType === undefined ? null : { localizedImage: [{ url: imageUrl, mediaType, language: "fr" }] };
	}
	if (imageAlternativeText !== null) {
		alert.imageAlternativeText = imageAlternativeText === "" ? null : translated(imageAlternativeText);
	}
	const impact = settings.impact?.entities ?? received;
	alert.informedEntity = impact.map(({ agencyId, routeId, directionId, stopId }) => ({
		...(agencyId === null ? {} : { agencyId }),
		...(routeId === null ? {} : { routeId }),
		...(directionId === null ? {} : { directionId }),
		...(stopId === null ? {} : { stopId }),
	}));
}

/** La dernière modification d'un flux, la plus récente parmi les réseaux demandés (cf. `changes`). */
const modifiedAt = (feed: string, networks: ReadonlySet<string>) =>
	Math.max(0, ...[...networks].map((network) => changes.modifiedAt(`${feed}:${network}`)));

/** Constate les positions à émettre, réseau par réseau, et rend la date de leur dernière modification. */
const positionsModifiedAt = (
	positions: Map<string, GtfsRealtime.transit_realtime.IVehiclePosition>,
	networks: ReadonlySet<string>,
) =>
	Math.max(
		0,
		...[...networks].map((network) =>
			changes.stamp(`vehicle-positions:${network}`, [...ofNetworks(positions, new Set([network]))]),
		),
	);

hono.get("/vehicle-positions", (c) => {
	const networks = requestedNetworks(c);
	const positions = publishedPositions(networks);
	return handleRequest(c, "protobuf", positionsModifiedAt(positions, networks), null, positions);
});
hono.get("/vehicle-positions.json", (c) => {
	const networks = requestedNetworks(c);
	const positions = publishedPositions(networks);
	return handleRequest(c, "json", positionsModifiedAt(positions, networks), null, positions);
});
hono.get("/trip-updates", (c) => {
	const networks = requestedNetworks(c);
	return handleRequest(
		c,
		"protobuf",
		modifiedAt("trip-updates", networks),
		publishedTripUpdates(networks),
		null,
		publishedDetourEntities(networks),
	);
});
hono.get("/trip-updates.json", (c) => {
	const networks = requestedNetworks(c);
	return handleRequest(
		c,
		"json",
		modifiedAt("trip-updates", networks),
		publishedTripUpdates(networks),
		null,
		publishedDetourEntities(networks),
	);
});
hono.get("/service-alerts", (c) => {
	const networks = requestedNetworks(c);
	return handleRequest(
		c,
		"protobuf",
		modifiedAt("service-alerts", networks),
		null,
		null,
		null,
		publishedAlerts(networks),
	);
});
hono.get("/service-alerts.json", (c) => {
	const networks = requestedNetworks(c);
	return handleRequest(c, "json", modifiedAt("service-alerts", networks), null, null, null, publishedAlerts(networks));
});
hono.get("/", (c) => {
	const networks = requestedNetworks(c);
	const positions = publishedPositions(networks);
	return handleRequest(
		c,
		c.req.query("format") === "json" ? "json" : "protobuf",
		Math.max(
			modifiedAt("trip-updates", networks),
			positionsModifiedAt(positions, networks),
			modifiedAt("service-alerts", networks),
		),
		publishedTripUpdates(networks),
		positions,
		publishedDetourEntities(networks),
		publishedAlerts(networks),
	);
});

serve({ fetch: hono.fetch, port: PORT });
console.log(`➔ Listening on :${PORT}`);

// ---

async function poll() {
	const fetched = await fetchFeed(VEHICLE_POSITIONS_URL, "Vehicle positions");
	const feed =
		fetched ?? GtfsRealtime.transit_realtime.FeedMessage.create({ header: { gtfsRealtimeVersion: "2.0" }, entity: [] });

	const nowSeconds = Math.floor(Date.now() / 1000);
	// Une course sans véhicule ne prouve qu'elle manque que si le flux des positions a vraiment répondu.
	if (isFreshFeed(fetched, nowSeconds)) missedTrips.vehicleFeedReceived(nowSeconds);
	const forgotten = registry.prune(nowSeconds);
	lineLocks.prune(nowSeconds);
	for (const vehicleId of announcedRuns.keys()) if (!registry.has(vehicleId)) announcedRuns.delete(vehicleId);
	for (const vehicleId of blockChanges.keys()) if (!registry.has(vehicleId)) blockChanges.delete(vehicleId);
	for (const vehicleId of lastRuns.keys()) if (!registry.has(vehicleId)) lastRuns.delete(vehicleId);
	for (const vehicleId of handovers.keys()) if (!registry.has(vehicleId)) handovers.delete(vehicleId);
	for (const vehicleId of detourRelays.keys()) if (!registry.has(vehicleId)) detourRelays.delete(vehicleId);
	for (const vehicleId of undepartedSnapshots.keys())
		if (!registry.has(vehicleId)) undepartedSnapshots.delete(vehicleId);
	for (const [vehicleId, seenAt] of sourceSeenAt)
		if (nowSeconds - seenAt > VEHICLE_MEMORY_DURATION) sourceSeenAt.delete(vehicleId);
	for (const [vehicleId, recordedAt] of freshestSaeRecord)
		if (nowSeconds - recordedAt > VEHICLE_MEMORY_DURATION) freshestSaeRecord.delete(vehicleId);
	recordCrews(nowSeconds);

	// Journées de service auxquelles une course annoncée peut appartenir, calculées une fois pour tout
	// le relevé : le calendrier ne change pas d'un véhicule à l'autre.
	const candidateDays = serviceDays(staticGtfs.data, [-1, 0, 1]);

	let published = 0;
	let preferredPositions = 0;
	let unresolvedTrips = 0;
	let refreshed = 0;
	let staleRecords = 0;
	let unprovenVehicles = 0;
	let frozenVehicles = 0;
	let awaitedVehicles = 0;
	let untrackedLines = 0;
	let deadheads = 0;
	let unknownVehicles = 0;
	let unlocated = 0;
	let heldByLock = 0;
	let heldByOther = 0;
	let changingBlock = 0;
	let unmannedVoitureClaims = 0;
	let prematureClaims = 0;
	let finishedRuns = 0;
	let regressions = 0;
	let awaitingHandover = 0;
	let outdatedRecords = 0;
	let undeparted = 0;
	let keptOnVoiture = 0;
	let branchRescues = 0;
	let branchMismatches = 0;
	let pullOutAttachments = 0;
	let detourRelayClaims = 0;
	/** Les véhicules dont la course vient d'être confirmée par la source, ce relevé-ci. */
	const confirmed = new Set<string>();

	/** Situe le véhicule sur la course indiquée, en comptant les échecs pour la ligne de synthèse. */
	const locateOn = (vehicleId: string, tripId: string, position: GtfsRealtime.transit_realtime.IPosition) => {
		const location = vehicleLocator.locate(vehicleId, tripId, position, nowSeconds);
		if (location === undefined) unlocated += 1;
		return location;
	};

	/**
	 * Situe le véhicule sur la course que le registre lui connaît. Rien à projeter s'il n'a jamais été
	 * publié, ou s'il l'a été sans course (haut-le-pied).
	 */
	const relocate = (vehicleId: string, position: GtfsRealtime.transit_realtime.IPosition) => {
		const tripId = registry.trip(vehicleId);
		return tripId === undefined ? undefined : locateOn(vehicleId, tripId, position);
	};

	// Astuce dit quelle course tient chaque véhicule, le SAE n'en décide qu'à défaut — Astuce muet sur le
	// véhicule, ou en panne (cf. `vehicleRecords`).
	const { records, outdated } = vehicleRecords(feed, nowSeconds);
	outdatedRecords += outdated;
	const legacyTripCount = records.filter((record) => record.legacyTrip).length;

	// Le flux plante parfois en gardant un en-tête frais et une poignée de véhicules figés depuis des
	// heures : c'est la mise à jour du plus récent véhicule qui dit s'il voit encore le réseau.
	const latestVehicleUpdate = Math.max(0, ...records.map(({ vehicle }) => Number(vehicle.timestamp ?? 0)));
	if (latestVehicleUpdate > 0) missedTrips.vehicleUpdated(latestVehicleUpdate, nowSeconds);

	for (const { vehicleId, vehicle, reading, legacyTrip, alternatives } of records) {
		if (!vehicle.trip?.tripId) continue;
		if (reading.source === "astuce") preferredPositions += 1;

		const lastSeenAt = Math.max(sourceSeenAt.get(vehicleId) ?? 0, reading.timestamp);
		sourceSeenAt.set(vehicleId, lastSeenAt);

		// Basculé par nos soins sur la course suivante de sa voiture, le véhicule perdu à quai n'a rien
		// de neuf à dire tant que la source republie son dernier relevé, sur la course achevée : le
		// relayer le ramènerait en arrière. Seul un relevé plus récent le lui rend (cf. `handOverAtTerminus`).
		const silentSince = handovers.get(vehicleId);
		if (silentSince !== undefined) {
			if (reading.timestamp <= silentSince) {
				awaitingHandover += 1;
				continue;
			}
			handovers.delete(vehicleId);
			console.log(`\t↻ ${vehicleId.padEnd(4, " ")}  retrouvé par la source après sa relève au terminus.`);
		}

		// Qu'une source cesse elle-même de réhorodater un véhicule est un aveu : elle l'a perdu. Le
		// contrôle porte sur le relevé retenu — un véhicule que le SAE a lâché mais qu'Astuce voit frais
		// reste donc publié, et c'est bien ce qu'on veut.
		if (!reading.timestamp || nowSeconds - reading.timestamp > VEHICLE_STALENESS) {
			staleRecords += 1;
			continue;
		}

		// La course que la source annonce n'est pas toujours celle qui circule : le GTFS décrit une même
		// course une fois par service, et le SAE se trompe d'exemplaire — il sort le samedi un vendredi.
		// On rattache donc l'annonce à la version du jour. Le flux ne parle que de courses en train de
		// rouler : l'instant du relevé suffit à les situer.
		//
		// L'ancien GTFS-RT, lui, se trompe de grille : la course qu'il annonce peut n'avoir aucune version
		// ce jour-là. On se contente alors de la plus proche qui circule (cf. `resolveNearestRun`).
		let run =
			resolveServiceRun(staticGtfs.data, candidateDays, vehicle.trip.tripId, nowSeconds) ??
			(legacyTrip ? resolveNearestRun(staticGtfs.data, candidateDays, vehicle.trip.tripId, nowSeconds) : undefined);
		if (run === undefined) unresolvedTrips += 1;
		let tripId = run?.tripId ?? vehicle.trip.tripId;

		// Arrivé au terminus de substitution d'une course déviée, le véhicule est reparti sur la suivante
		// de sa voiture, mais le SAE lui laisse la course achevée (cf. `detourRelays`). Elle cède la place
		// à la course de relève, comme si la source l'annonçait.
		const relay = detourRelays.get(vehicleId);
		let relayed: ServiceRun | undefined;
		if (relay !== undefined && runIsOver(relay.to.tripId, relay.to.date, candidateDays, nowSeconds)) {
			detourRelays.delete(vehicleId);
		} else if (relay !== undefined && run?.tripId === relay.from.tripId && run.date === relay.from.date) {
			relayed = relay.to;
			run = relay.to;
			tripId = relay.to.tripId;
			detourRelayClaims += 1;
		}

		// La destination du SAE impose un quai là où des courses de même ligne et de même sens divergent :
		// la branche du métro au départ de Boulingrin, le quai d'arrivée vers Boulingrin (cf.
		// {@link DESTINATION_STOPS}). Une course qui ne le dessert pas n'est pas la sienne, d'où qu'elle
		// vienne. On le recale alors, dans l'ordre :
		//  1. sur une autre course que les sources lui prêtent — ses autres entités SAE, l'autre flux, la
		//     course de l'instantané SIRI, d'où vient la destination ;
		//  2. sur la course qu'on lui publie déjà, si elle dessert le bon quai : l'annonce est ignorée ;
		//  3. sur la course qui dessert le bon quai et dont l'horaire colle à sa position (cf.
		//     `recalibrateOnDestination`).
		// Faute de quoi l'annonce est écartée plus bas, une fois le mouvement relevé.
		//
		// Avant tout cela, la mise en ligne (cf. {@link PULL_OUT_DESTINATIONS}) : le métro qui sort du dépôt
		// vers un départ d'Europe affiche « Europe », et le SAE lui prête une course de l'autre sens. On le
		// rattache au prochain départ d'Europe que personne ne tient, et il le garde ensuite (cf.
		// `pullOutAttachment`). Il est publié dans le sens de cette course, et non de l'annonce.
		const destinationName = freshDestination(vehicleId, nowSeconds);
		let branchMismatch: string | undefined;
		const pullOut =
			run === undefined ? undefined : pullOutAttachment(vehicleId, run, destinationName, candidateDays, nowSeconds);
		if (pullOut !== undefined) {
			if (!pullOut.kept) {
				pullOutAttachments += 1;
				console.warn(
					`\t⤳ ${vehicleId.padEnd(4, " ")}  ${(vehicle.trip.routeId ?? "").padEnd(10, " ")} — girouette "${destinationName}" sur la course ${run?.tripId} : sortie du dépôt, rattaché au départ ${pullOut.run.tripId}.`,
				);
			}
			run = pullOut.run;
			tripId = pullOut.run.tripId;
		} else if (run !== undefined && contradictsDestination(staticGtfs.data, run.tripId, destinationName)) {
			const rejected = run.tripId;
			const meta = staticGtfs.data.trips.get(rejected);
			const fits = (candidate: ServiceRun | undefined): candidate is ServiceRun => {
				if (candidate === undefined) return false;
				const candidateMeta = staticGtfs.data.trips.get(candidate.tripId);
				return (
					candidateMeta !== undefined &&
					candidateMeta.routeId === meta?.routeId &&
					candidateMeta.directionId === meta.directionId &&
					!contradictsDestination(staticGtfs.data, candidate.tripId, destinationName) &&
					!runIsOver(candidate.tripId, candidate.date, candidateDays, nowSeconds)
				);
			};

			const monitoredTrip = vehicleMonitoring.journeys?.get(vehicleId)?.tripId;
			const rescue = [
				...alternatives,
				...(monitoredTrip === undefined ? [] : [{ tripId: monitoredTrip, legacy: false }]),
			]
				.map(({ tripId: candidate, legacy }) =>
					legacy
						? (resolveServiceRun(staticGtfs.data, candidateDays, candidate, nowSeconds) ??
							resolveNearestRun(staticGtfs.data, candidateDays, candidate, nowSeconds))
						: resolveServiceRun(staticGtfs.data, candidateDays, candidate, nowSeconds),
				)
				.find(fits);
			const current = registry.run(vehicleId);

			if (rescue !== undefined) {
				branchRescues += 1;
				console.warn(
					`\t⑂ ${vehicleId.padEnd(4, " ")}  ${(vehicle.trip.routeId ?? "").padEnd(10, " ")} — course ${rejected} qui ne dessert pas le quai de "${destinationName}" : la source lui prête aussi ${rescue.tripId}, retenue.`,
				);
				run = rescue;
				tripId = rescue.tripId;
			} else if (fits(current)) {
				// Celle qu'on lui publie dessert le bon quai : l'annonce est écartée plus bas, la course gardée.
				branchMismatch = rejected;
			} else {
				const recalibrated =
					meta === undefined
						? undefined
						: recalibrateOnDestination(
								vehicleId,
								meta.routeId,
								meta.directionId,
								destinationName,
								reading.position,
								candidateDays,
								nowSeconds,
							);
				if (recalibrated !== undefined) {
					branchRescues += 1;
					console.warn(
						`\t⌖ ${vehicleId.padEnd(4, " ")}  ${(vehicle.trip.routeId ?? "").padEnd(10, " ")} — course ${rejected} qui ne dessert pas le quai de "${destinationName}" : recalé sur ${recalibrated.run.tripId}, ${describeDelay(recalibrated.delay)} sur l'horaire.`,
					);
					run = recalibrated.run;
					tripId = recalibrated.run.tripId;
				} else branchMismatch = rejected;
			}
		}

		// Une course que la source dit au rang de départ n'a pas dépassé son deuxième arrêt. Si le
		// véhicule l'attendait déjà au terminus, la position qui l'en éloigne est celle, figée, que le SAE
		// prête à une course qu'il ne suit pas encore (cf. `undepartedSnapshots`) : on prend la course,
		// mais le véhicule reste à quai, là où on l'avait laissé. Une position qui change, elle, vient
		// d'un vrai relevé, et passe.
		let observedPosition = reading.position;
		const lastPublished = registry.entity(vehicleId)?.position;
		// Le rang qu'annonce la source se rapporte à la course achevée, et non à la course de relève.
		if (
			reading.source === "cityway" &&
			relayed === undefined &&
			lastPublished &&
			strayedFromOrigin(tripId, vehicle.currentStopSequence, reading.position, lastPublished)
		) {
			const signature = `${reading.position.latitude},${reading.position.longitude},${reading.position.bearing}`;
			const snapshot = undepartedSnapshots.get(vehicleId);
			if (snapshot === undefined || snapshot === signature) {
				undepartedSnapshots.set(vehicleId, signature);
				observedPosition = lastPublished;
				undeparted += 1;
			} else undepartedSnapshots.delete(vehicleId);
		} else undepartedSnapshots.delete(vehicleId);

		// Le départ de la course. Tant qu'il n'est pas passé, l'immobilité du véhicule s'explique
		// d'elle-même — il patiente à son terminus — et aucune des durées ne court contre lui : ni le gel
		// du suivi, ni la sortie du feed, ni l'oubli (cf. `awaitsDeparture`).
		let departsAt = departureOf(run, candidateDays);
		const awaitingDeparture = awaitsDeparture(departsAt, nowSeconds);

		// Ce qu'une source réhorodate n'est pas fiable pour autant : seul le mouvement constaté prouve
		// qu'elle a encore le véhicule au bout du fil, et date sa position. L'empreinte se tient par flux,
		// deux sources ne donnant jamais tout à fait la même coordonnée.
		const movement = movementTracker.observe(
			vehicleId,
			reading.source,
			observedPosition,
			reading.timestamp,
			nowSeconds,
			awaitingDeparture,
		);

		// Jamais vu bouger : on ne sait pas si ce véhicule roule ou dort depuis des heures. Il n'entre
		// dans le feed qu'au premier mouvement constaté, et non au relevé suivant sa découverte.
		if (movement.kind === "unproven") {
			unprovenVehicles += 1;
			continue;
		}

		// Immobile de longue date : la source parle encore de lui, mais ne le voit plus. L'entrée reste
		// telle quelle et sortira d'elle-même du feed, faute d'être rafraîchie.
		if (movement.kind === "frozen") {
			frozenVehicles += 1;
			continue;
		}

		const { position: movedPosition, timestamp } = movement;
		if (movement.kind === "still" && awaitingDeparture) awaitedVehicles += 1;

		const occupancyStatus = vehicleOccupancyStatuses.get(vehicleId)?.status;
		const routeId = vehicle.trip.routeId ?? "";
		const lineId = routeId.split(":").at(-1) ?? "";

		// La girouette tient ou lève le verrou de ligne quoi que la source annonce : elle seule dit si le
		// véhicule a quitté la ligne où on l'a laissé (cf. `useLineLocks`).
		const lockedRouteId = lineLocks.observe(vehicleId, destinationName, nowSeconds);

		// Ligne sans vrai temps réel : la source y rebadge l'horaire théorique, sa course ne vaut rien.
		// Le véhicule n'est jamais publié de ce fait — tout au plus voit-il sa position rafraîchie s'il
		// l'a déjà été depuis une ligne qui, elle, tient debout.
		if (!hasSourceRealtime(lineId, tripId)) {
			untrackedLines += 1;
			if (registry.refresh(vehicleId, movedPosition, timestamp, occupancyStatus, relocate(vehicleId, movedPosition)))
				refreshed += 1;
			else unknownVehicles += 1;
			continue;
		}

		// Haut-le-pied : le véhicule rentre au dépôt. On le publie parce qu'il roule, mais sans course —
		// celle que le SAE continue de lui prêter ne dessert plus personne. La girouette porte alors le
		// seul renseignement utile, on la republie. Elle n'appartient à aucune ligne : le verrou est déjà
		// tombé, et le véhicule repartira sur la ligne que la vérification lui confirmera.
		if (isDepotDestination(destinationName)) {
			deadheads += 1;
			registry.publish(
				vehicleId,
				{
					vehicle: { id: `TCAR:${vehicleId}`, label: destinationName },
					position: movedPosition,
					timestamp,
					occupancyStatus,
				},
				timestamp,
				// Sans course, il n'attend aucun départ : rentré au dépôt, son immobilité est définitive.
				undefined,
			);
			continue;
		}

		// Course qui ne circule ni hier, ni aujourd'hui, ni demain, et qu'aucune course du jour ne
		// remplace : l'annonce est fausse. L'ancien GTFS-RT en fait alterner un véhicule d'un relevé à
		// l'autre entre sa vraie course et une course du samedi le dimanche. Comme pour une annonce
		// démentie, seule la position est rafraîchie, sur la course déjà publiée.
		//
		// La course annoncée est en revanche publiée telle quelle, faute de mieux, quand la course déjà
		// publiée ne peut plus servir : le véhicule n'en a encore aucune, ou il a changé de ligne ou de
		// sens — la course gardée serait alors fausse à coup sûr. La première course rattachée la
		// remplacera.
		// Rattaché à sa mise en ligne, le véhicule roule dans le sens de cette course-là : l'annonce, prise
		// dans l'autre, n'en dit rien.
		const directionId =
			pullOut !== undefined
				? (staticGtfs.data.trips.get(pullOut.run.tripId)?.directionId ?? 0)
				: (vehicle.trip.directionId ?? 0);
		// La course de relève se publie dans son propre sens. La vérification, elle, reste faite sur le sens
		// de l'annonce : le flux Astuce reprend la course que lui donne le SAE, et démentirait le bon.
		const publishedDirectionId =
			relayed === undefined ? directionId : (staticGtfs.data.trips.get(relayed.tripId)?.directionId ?? directionId);
		if (run === undefined && registry.runsOn(vehicleId, routeId, directionId)) {
			console.warn(
				`\t✘ ${vehicleId.padEnd(4, " ")}  ${routeId.padEnd(10, " ")} — course "${vehicle.trip.tripId}" rattachée à aucune journée de service.`,
			);

			if (registry.refresh(vehicleId, movedPosition, timestamp, occupancyStatus, relocate(vehicleId, movedPosition)))
				refreshed += 1;
			continue;
		}

		const check = verifyVehicle(
			{ routeId, lineId, directionId },
			freshVerification(vehicleId, nowSeconds),
			destinationName,
			lockedRouteId,
		);

		// Ni le flux de vérification ni la girouette ne confirment la ligne annoncée — ou la girouette la
		// confirme, mais le véhicule est verrouillé sur une autre ligne qu'elle confirme tout autant : on
		// ne relaie pas la course, mais on continue de rafraîchir la position sur la dernière course
		// connue, sinon le véhicule se fige. Jamais publié, il n'a pas de course à conserver : on ne fait
		// rien.
		if (!check.valid) {
			const verified = check.verified;
			if (check.lockedRouteId !== undefined) {
				heldByLock += 1;
				console.warn(
					`\t✘ ${vehicleId.padEnd(4, " ")}  ${routeId.padEnd(10, " ")} ${directionId} — verrouillé sur ${check.lockedRouteId}, girouette "${check.destinationName}".`,
				);
			} else {
				// La girouette, elle, dit vrai : si elle n'appartient pas à la ligne annoncée, c'est d'abord que
				// la source se trompe de ligne. Elle est recopiée telle quelle pour le cas où la table serait
				// incomplète : c'est alors la chaîne à reporter dans LINE_DESTINATIONS.
				console.warn(
					`\t✘ ${vehicleId.padEnd(4, " ")}  ${routeId.padEnd(10, " ")} ${directionId} — flux "${verified ? `${verified.routeId}/${verified.directionId}` : "?"}", girouette "${check.destinationName || "?"}".`,
				);
			}

			if (registry.refresh(vehicleId, movedPosition, timestamp, occupancyStatus, relocate(vehicleId, movedPosition)))
				refreshed += 1;
			else unknownVehicles += 1;
			continue;
		}

		// Course démentie par la destination, et rien sur quoi recaler le véhicule : on ne la relaie pas.
		// Seule la position est rafraîchie, sur la course déjà publiée — à moins qu'elle aussi ne soit
		// démentie : le véhicule sort alors sans course, jusqu'à ce qu'une bonne lui soit annoncée.
		if (branchMismatch !== undefined) {
			branchMismatches += 1;
			console.warn(
				`\t✘ ${vehicleId.padEnd(4, " ")}  ${routeId.padEnd(10, " ")} ${directionId} — course ${branchMismatch} qui ne dessert pas le quai de "${destinationName}" : écartée.`,
			);

			const kept = registry.trip(vehicleId);
			if (kept !== undefined && contradictsDestination(staticGtfs.data, kept, destinationName)) {
				registry.release(vehicleId);
				console.log(
					`\t⊘ ${vehicleId.padEnd(4, " ")}  course ${kept} retirée : qui ne dessert pas le quai de "${destinationName}".`,
				);
			}

			if (registry.refresh(vehicleId, movedPosition, timestamp, occupancyStatus, relocate(vehicleId, movedPosition)))
				refreshed += 1;
			else unknownVehicles += 1;
			continue;
		}

		// Un bus reste sur sa voiture. Le SAE qui lui prête la course d'une autre se trompe presque
		// toujours, et le temps de quelques relevés : on ne l'y croit qu'au bout de
		// {@link BLOCK_CHANGE_CONFIRMATION} d'annonces sans retour à sa voiture, et seule sa position est
		// rafraîchie d'ici là — sauf si le bus a quitté le premier arrêt de la course annoncée en la
		// réclamant depuis qu'il y était à quai : la régulation a permuté pour de bon les bus qui s'y
		// retrouvaient (cf. {@link ORIGIN_RADIUS}). La voiture ne le lie que
		// tant que sa course n'est pas finie (cf.
		// {@link RUN_OVER_MARGIN}) ; une course sans voiture ne lie rien, ni n'est liée.
		//
		// Deux annonces sont écartées d'emblée, seule la position étant rafraîchie :
		//  - une course finie (cf. `runIsOver`). Le SAE garde un véhicule sur sa course achevée bien après
		//    son terminus ; le balayage de fin de relevé la lui retire ;
		//  - une course de sa voiture qui précède la sienne, et dont l'arrivée est passée. Au terminus, le
		//    flux porte la course qu'il vient d'achever à côté de celle qu'il entame, et sort parfois la
		//    première : le bus y revenait par intermittence, jusqu'à vingt minutes après être reparti.
		if (run !== undefined && runIsOver(run.tripId, run.date, candidateDays, nowSeconds)) {
			finishedRuns += 1;
			if (registry.refresh(vehicleId, movedPosition, timestamp, occupancyStatus, relocate(vehicleId, movedPosition)))
				refreshed += 1;
			continue;
		}

		/** Changement de voiture confirmé, qui n'est consommé qu'une fois la course effectivement prise. */
		let confirmedBlockChange: { from: string | undefined; to: string; departed: boolean } | undefined;
		if (run !== undefined) {
			const current = registry.run(vehicleId);
			if (current !== undefined && precedesFinished(run, current, candidateDays, nowSeconds)) {
				regressions += 1;
				if (registry.refresh(vehicleId, movedPosition, timestamp, occupancyStatus, relocate(vehicleId, movedPosition)))
					refreshed += 1;
				continue;
			}

			// Ce que la source annonce, avant tout jugement sur la voiture : un titulaire que le SAE a mis
			// sur une autre course ne réclame plus la sienne, même si on ne l'y croit pas encore. Le
			// 2026-12-12 sur le T3, le 6409 immobilisé à Durécu-Lavoisier sur la course de la 01, remplacé
			// par le 6237 de la 13 : le SAE a passé le 6409 sur la 13 à 17:06, mais l'annonce, écartée
			// comme changement de voiture à quai, n'était jamais retenue ; le 6409 passait pour réclamer
			// toujours la course de la 01, et le 6237, parti avec, n'y a été publié qu'à 17:16.
			announcedRuns.set(vehicleId, tripRun(run.tripId, run.date));

			const currentVoiture = current === undefined ? undefined : voitureOf(current.tripId, current.date);
			const claimedVoiture = voitureOf(run.tripId, run.date);
			// Une course que la destination dément ne lie le véhicule à rien : il n'a jamais été sur cette
			// voiture-là, et la course annoncée — qui, elle, dessert sa branche — passe sans attendre.
			const astray = current !== undefined && contradictsDestination(staticGtfs.data, current.tripId, destinationName);
			const bound =
				current !== undefined &&
				currentVoiture !== undefined &&
				claimedVoiture !== undefined &&
				currentVoiture !== claimedVoiture &&
				!astray &&
				!runIsOver(current.tripId, current.date, candidateDays, nowSeconds);

			// Arrivé au bout de sa course, le véhicule qui patiente au quai d'où sa voiture repart attend le
			// départ de celle-ci, et non celui d'une autre que le SAE lui prête à quai : on le publie sur la
			// course suivante de sa voiture, et la permutation ne passe que s'il part avec, et que le SAE la
			// lui tient après le départ (cf. {@link ORIGIN_RADIUS}, {@link DEPARTURE_CONFIRMATION}). Il en va
			// de même une fois sa course finie, quand elle ne le lie plus à sa voiture (cf.
			// {@link RUN_OVER_MARGIN}) : c'est la dernière qu'on lui a publiée qui dit laquelle il attend.
			//
			// Le métro à Boulingrin : mesuré le 2026-12-05 de 17:37 à 19:07, le SAE donne à la rame arrivée
			// au quai B le départ suivant du quai C, celui d'une autre voiture, cinq minutes après le sien,
			// et ne la remet sur sa voiture que 40 à 60 s après son départ. On la publiait à quai sur sa
			// course d'arrivée, puis sur le départ de l'autre voiture, cru au départ, puis cinq minutes en
			// route sur celui-ci, le temps de croire le retour du SAE sur la sienne (cf.
			// {@link BLOCK_CHANGE_CONFIRMATION}) : 844, 845, 857, 841, 848, 842, 840, chaque rame arrivée en
			// retard. Le départ ainsi pris à une autre rame lui manquait aussi : perdue par le SAE au quai C,
			// elle ne pouvait y être relevée (cf. `handOverAtTerminus`) tant que la première le tenait.
			// Pas davantage sur la course de sa voiture si elle part sur l'autre branche que sa destination.
			const continuation =
				claimedVoiture !== undefined && claimedVoiture !== currentVoiture
					? voitureContinuation(
							vehicleId,
							run,
							current ?? lastRuns.get(vehicleId),
							movedPosition,
							candidateDays,
							nowSeconds,
						)
					: undefined;
			const own =
				continuation !== undefined && contradictsDestination(staticGtfs.data, continuation.tripId, destinationName)
					? undefined
					: continuation;

			if (own !== undefined && claimedVoiture !== undefined) {
				keptOnVoiture += 1;
				console.warn(
					`\t✘ ${vehicleId.padEnd(4, " ")}  ${routeId.padEnd(10, " ")} ${directionId} — voiture ${voitureOf(own.tripId, own.date)} → ${claimedVoiture} (course ${tripId}) annoncée à quai : on attend le départ sur ${own.tripId}.`,
				);
				// Comme si la source l'y avait annoncé à quai : parti avec la course de l'autre voiture, il y
				// passe dès que le SAE la lui a tenue {@link DEPARTURE_CONFIRMATION}.
				blockChanges.set(vehicleId, {
					voiture: claimedVoiture,
					since: nowSeconds,
					seenAtOrigin: true,
					departedAt: undefined,
				});
				run = own;
				tripId = own.tripId;
				departsAt = departureOf(own, candidateDays);
			} else if (!bound) {
				blockChanges.delete(vehicleId);
				if (astray && currentVoiture !== claimedVoiture)
					console.log(
						`\t⇄ ${vehicleId.padEnd(4, " ")}  ${routeId.padEnd(10, " ")} ${directionId} — change de voiture, course ${current?.tripId} qui ne dessert pas le quai de "${destinationName}" : ${currentVoiture} → ${claimedVoiture}.`,
					);
			} else {
				// Loin de son terminus de départ, le véhicule roule : la course d'une autre voiture qui ne part
				// que dans plus de {@link PREMATURE_CLAIM_LEAD} n'est pas la sienne. L'annonce n'est pas
				// comptée, et ne le sera pas davantage à l'approche de ce départ.
				const atOrigin = isAtOrigin(run.tripId, movedPosition);
				const claimedMidnight = candidateDays.find(({ date }) => date === run?.date)?.midnight;
				const claimedDeparture = staticGtfs.data.tripDepartures.get(run.tripId);
				const lead =
					claimedMidnight === undefined || claimedDeparture === undefined
						? undefined
						: claimedMidnight + claimedDeparture - nowSeconds;
				if (!atOrigin && lead !== undefined && lead > PREMATURE_CLAIM_LEAD) {
					blockChanges.delete(vehicleId);
					changingBlock += 1;
					prematureClaims += 1;
					console.warn(
						`\t✘ ${vehicleId.padEnd(4, " ")}  ${routeId.padEnd(10, " ")} ${directionId} — voiture ${currentVoiture} → ${claimedVoiture} (course ${tripId}) annoncée en route, ${Math.round(lead / 60)} min avant son départ : ignorée.`,
					);
					if (
						registry.refresh(vehicleId, movedPosition, timestamp, occupancyStatus, relocate(vehicleId, movedPosition))
					)
						refreshed += 1;
					continue;
				}

				const previous = blockChanges.get(vehicleId);
				const pending = previous?.voiture === claimedVoiture ? previous : undefined;
				const since = pending?.since ?? nowSeconds;

				// Annoncée au premier arrêt de la course, puis tenue au départ : c'est la régulation qui a
				// permuté les deux bus, on la croit sans attendre la confirmation au long cours (cf.
				// {@link ORIGIN_RADIUS}). L'annonce faite à quai ne suffit pas — le SAE peut encore se
				// raviser tant que le bus patiente —, seul compte qu'il soit physiquement parti avec, et
				// qu'elle lui soit tenue un moment ensuite : le SAE ne se reprend parfois qu'en route (cf.
				// {@link DEPARTURE_CONFIRMATION}). Pour la même raison, la confirmation au long cours
				// n'aboutit jamais à quai : un bus qui patiente n'a encore rien prouvé.
				const seenAtOrigin = (pending?.seenAtOrigin ?? false) || atOrigin;
				const departedAt = seenAtOrigin && !atOrigin ? (pending?.departedAt ?? nowSeconds) : undefined;
				const departed = departedAt !== undefined && nowSeconds - departedAt >= DEPARTURE_CONFIRMATION;
				blockChanges.set(vehicleId, { voiture: claimedVoiture, since, seenAtOrigin, departedAt });

				// Une permutation a besoin d'une contrepartie : la voiture annoncée avait un bus, ou celle que
				// le véhicule quitte en a retrouvé un. Sans l'une ni l'autre, la voiture annoncée ne roule pas,
				// et le SAE donne au bus en retard le départ voisin de celle-ci, au même terminus : il l'y
				// laisse 5 à 15 minutes, puis le rend à sa voiture (cf. {@link VOITURE_CREW_MEMORY}). Le
				// changement attend donc que la voiture quittée soit reprise par un autre, ou que sa course
				// soit finie et ne le lie plus. L'annonce reste comptée d'ici là : une relève qui se confirme
				// passe aussitôt.
				const uncovered = !hasCrew(claimedVoiture) && !hasCrew(currentVoiture, vehicleId);

				if (uncovered || atOrigin || (!departed && nowSeconds - since < BLOCK_CHANGE_CONFIRMATION)) {
					changingBlock += 1;
					if (uncovered) unmannedVoitureClaims += 1;
					console.warn(
						`\t✘ ${vehicleId.padEnd(4, " ")}  ${routeId.padEnd(10, " ")} ${directionId} — voiture ${currentVoiture} → ${claimedVoiture} (course ${tripId}) annoncée depuis ${Math.round((nowSeconds - since) / 60)} min${atOrigin ? ", à quai au terminus" : departedAt !== undefined ? `, tenue depuis le départ il y a ${nowSeconds - departedAt} s` : ""}${uncovered ? ", vers une voiture qui ne roule pas, sans relève de la sienne" : ""}.`,
					);

					if (
						registry.refresh(vehicleId, movedPosition, timestamp, occupancyStatus, relocate(vehicleId, movedPosition))
					)
						refreshed += 1;
					continue;
				}

				// L'annonce reste comptée tant que la course n'a pas changé de main : tenue par un autre
				// (ci-dessous), elle passera dès qu'il la lâche, sans repartir pour un délai de confirmation.
				confirmedBlockChange = { from: currentVoiture, to: claimedVoiture, departed };
			}
		}

		// Le SAE prête volontiers à un véhicule la course d'un autre qui la tient toujours : un bus en
		// retard se voit attribuer celle du bus qui le rattrape, et les deux la réclament ensemble — le
		// flux, qui n'en publie qu'une entité, sort l'un ou l'autre au gré des relevés. La relayer
		// mettrait deux véhicules sur une course, et aucun sur celle que le premier assure vraiment.
		//
		// Le véhicule déjà publié sur la course la garde donc tant qu'il la réclame encore, et
		// l'arrivant n'en voit que sa position rafraîchie, sur la course qu'on lui connaissait. Elle ne
		// change de main que si son titulaire sort du feed, ou si la source lui en a prêté une autre :
		// une permutation de services décidée par la régulation passe ainsi en deux relevés. L'ancien
		// titulaire perd alors la course sur-le-champ, et reste publié sans course jusqu'à ce que la
		// sienne lui soit confirmée : une course n'a jamais deux véhicules. Un titulaire dont on ignore
		// ce qu'il réclame — publié avant un redémarrage — la garde.
		if (run !== undefined) {
			// Comparée à ce que la source annonce au titulaire (cf. `announcedRuns`), et non à la course de
			// sa voiture qu'on lui garde à quai : si elle annonce à un autre véhicule la course qu'on garde
			// à celui-ci, c'est que la régulation les a permutés, et l'autre la reprend aussitôt.
			const claimed = tripRun(run.tripId, run.date);
			const holder = registry.holderOf(run.tripId, run.date, vehicleId, nowSeconds);
			// Un titulaire que sa destination envoie sur l'autre branche n'a pas cette course, quoi qu'il réclame.
			const holderAstray =
				holder !== undefined &&
				contradictsDestination(staticGtfs.data, run.tripId, freshDestination(holder, nowSeconds));
			if (holder !== undefined && !holderAstray && (announcedRuns.get(holder) ?? claimed) === claimed) {
				heldByOther += 1;
				console.warn(
					`\t✘ ${vehicleId.padEnd(4, " ")}  ${routeId.padEnd(10, " ")} ${directionId} — course ${tripId} tenue par ${holder}${confirmedBlockChange ? `, changement de voiture ${confirmedBlockChange.from} → ${confirmedBlockChange.to} confirmé` : ""}.`,
				);

				if (registry.refresh(vehicleId, movedPosition, timestamp, occupancyStatus, relocate(vehicleId, movedPosition)))
					refreshed += 1;
				else unknownVehicles += 1;
				continue;
			}

			if (confirmedBlockChange !== undefined) {
				blockChanges.delete(vehicleId);
				console.log(
					`\t⇄ ${vehicleId.padEnd(4, " ")}  ${routeId.padEnd(10, " ")} ${directionId} — change de voiture${confirmedBlockChange.departed ? " au départ du terminus" : ""} : ${confirmedBlockChange.from} → ${confirmedBlockChange.to}.`,
				);
			}

			if (holder !== undefined) {
				registry.release(holder);
				console.log(
					`\t⇄ ${vehicleId.padEnd(4, " ")}  ${routeId.padEnd(10, " ")} ${directionId} — reprend la course ${tripId} à ${holder}, ${holderAstray ? "dont la destination la dément" : "qui en réclame une autre"}.`,
				);
			}
		}

		// La source annonce bien un quai et un rang, mais on ne les lit plus : ils sont recalculés ici
		// comme ils le sont pour un véhicule qu'on ne sait pas vérifier, d'après la seule position.
		// En route vers le départ de sa mise en ligne, le véhicule n'est pas encore sur son tracé : il approche
		// de son premier arrêt.
		const located = locateOn(vehicleId, tripId, movedPosition);
		const firstStop = pullOut === undefined ? undefined : staticGtfs.data.tripStopSequences.get(tripId)?.[0];
		const location: VehicleLocation | undefined =
			located ??
			(firstStop === undefined
				? undefined
				: {
						currentStopSequence: firstStop.stopSequence,
						stopId: firstStop.stopId,
						currentStatus: GtfsRealtime.transit_realtime.VehiclePosition.VehicleStopStatus.INCOMING_AT,
					});

		published += 1;
		confirmed.add(vehicleId);
		if (run !== undefined) lastRuns.set(vehicleId, run);
		registry.publish(
			vehicleId,
			{
				trip: {
					tripId,
					routeId,
					directionId: publishedDirectionId,
					startTime: startTimeOf(staticGtfs.data, tripId),
					startDate: run?.date,
					scheduleRelationship: GtfsRealtime.transit_realtime.TripDescriptor.ScheduleRelationship.SCHEDULED,
				},
				vehicle: { id: `TCAR:${vehicleId}` },
				position: movedPosition,
				currentStopSequence: location?.currentStopSequence,
				stopId: location
					? canonicalStopId(staticGtfs.data, location.stopId, {
							routeId,
							directionId: publishedDirectionId,
							tripId,
							stopSequence: location.currentStopSequence,
						})
					: undefined,
				currentStatus: location?.currentStatus,
				timestamp,
				occupancyStatus,
			},
			timestamp,
			departsAt,
		);
		lineLocks.lock(vehicleId, routeId, nowSeconds);
		if (pullOut !== undefined && run !== undefined) pullOuts.set(vehicleId, run);

		console.log(
			`\t⛛ ${vehicleId.padEnd(4, " ")}  ${routeId.padEnd(10, " ")} ${publishedDirectionId} (${check.by}${relayed === undefined ? "" : ", relayed"}${describeStillness(movement, departsAt, nowSeconds)}) — ${describeLocation(location)}`,
		);

		if (run !== undefined && relayed === undefined) {
			const next = detourTerminusRelay(vehicleId, run, location, candidateDays, nowSeconds);
			if (next !== undefined) {
				detourRelays.set(vehicleId, { from: run, to: next });
				console.log(
					`\t↻ ${vehicleId.padEnd(4, " ")}  ${routeId.padEnd(10, " ")} — au terminus de déviation de la course ${tripId} : relève sur la course ${next.tripId}.`,
				);
			}
		}
	}

	// Le SAE perd les rames à quai à Boulingrin, et ne les retrouve qu'une fois reparties : on les bascule
	// nous-mêmes sur la course suivante de leur voiture, qui les y attend (cf. `handOverAtTerminus`).
	// Seul compte le silence de la source : le relevé qu'elle republie tel quel, sur la course achevée,
	// passe la vérification comme un autre tant qu'il n'a pas {@link VEHICLE_STALENESS}.
	//
	// Le véhicule basculé reste dans le feed au moins jusqu'à l'arrivée de sa nouvelle course, que la
	// source le retrouve ou non en route : le métro qui part vers Technopôle ne lui réapparaît qu'un
	// quart d'heure plus loin. L'arrivée suit les trip updates, d'où la garde reprise à chaque relevé.
	let handedOver = 0;
	for (const { vehicleId, tripId, date, movedAt } of registry.assignments(nowSeconds)) {
		if (handovers.has(vehicleId)) {
			const arrival = runArrival(tripId, date, candidateDays);
			if (arrival !== undefined) registry.holdUntil(vehicleId, arrival);
			continue;
		}
		const seenAt = sourceSeenAt.get(vehicleId);
		if (seenAt === undefined || nowSeconds - seenAt < HANDOVER_SILENCE) continue;

		const next = handOverAtTerminus(vehicleId, { tripId, date }, candidateDays, nowSeconds);
		if (next === undefined) continue;

		handovers.set(vehicleId, seenAt);
		// La course lui revient comme s'il la réclamait : un autre que le SAE y mettrait à quai ne la lui
		// prend pas sur une annonce fugace (cf. `holderOf`).
		announcedRuns.set(vehicleId, tripRun(next.run.tripId, next.run.date));
		lastRuns.set(vehicleId, next.run);
		registry.publish(vehicleId, next.entity, movedAt, departureOf(next.run, candidateDays));
		const arrival = runArrival(next.run.tripId, next.run.date, candidateDays);
		if (arrival !== undefined) registry.holdUntil(vehicleId, arrival);
		handedOver += 1;
		console.log(
			`\t↻ ${vehicleId.padEnd(4, " ")}  ${(next.entity.trip?.routeId ?? "").padEnd(10, " ")} — muet depuis ${Math.round((nowSeconds - seenAt) / 60)} min au terminus de la course ${tripId} : relève sur la course ${next.run.tripId}.`,
		);
	}

	// Rattaché à sa mise en ligne d'après sa girouette, le véhicule garde sa course jusqu'à son arrivée,
	// que la source le perde ou non en route : passé Avenue de Caen, le SAE perd souvent le métro qui
	// gagne Europe, et ne le retrouve qu'à Technopôle (cf. {@link PULL_OUT_DESTINATIONS}). Sans quoi le
	// départ partirait non honoré, et les suivantes de sa voiture avec lui. La garde est reprise à chaque
	// relevé : une publication la lève.
	for (const [vehicleId, pulled] of pullOuts) {
		const current = registry.run(vehicleId);
		if (current?.tripId !== pulled.tripId || current.date !== pulled.date) {
			pullOuts.delete(vehicleId);
			continue;
		}
		const arrival = runArrival(pulled.tripId, pulled.date, candidateDays);
		if (arrival !== undefined) registry.holdUntil(vehicleId, arrival);
	}

	// Ce que les règles du relevé ne voient pas, faute d'annonce à juger : un véhicule ne garde pas une
	// course finie, ni une qu'il ne suit plus — loin de son tracé depuis {@link OFF_ROUTE_LIMIT} sans que
	// la source la lui confirme —, et une course n'a jamais deux véhicules (cf. `dedupe`). Il sort alors
	// sans course, jusqu'à ce que la source lui en confirme une.
	let dropped = 0;
	for (const { vehicleId, tripId, date, assignedAt, movedAt } of registry.assignments(nowSeconds)) {
		const over = runIsOver(tripId, date, candidateDays, nowSeconds);
		const lastOnRoute = vehicleLocator.locatedAt(vehicleId, tripId) ?? assignedAt;
		// La mise en ligne commence loin de son tracé, et le SAE perd le véhicule en route : seule son
		// arrivée la lui retire.
		const pulledOut = pullOuts.get(vehicleId)?.tripId === tripId;
		const offRoute =
			!pulledOut &&
			!confirmed.has(vehicleId) &&
			vehicleLocator.hasRoute(tripId, nowSeconds) &&
			movedAt - lastOnRoute > OFF_ROUTE_LIMIT;
		// Le véhicule qu'on n'a pas vu ce tour-ci — relevé figé, relève au terminus — garde une course que
		// sa destination dément : on la lui retire aussi (cf. {@link DESTINATION_STOPS}).
		const destinationName = freshDestination(vehicleId, nowSeconds);
		const astray = !confirmed.has(vehicleId) && contradictsDestination(staticGtfs.data, tripId, destinationName);
		if (!over && !offRoute && !astray) continue;

		registry.release(vehicleId);
		dropped += 1;
		console.log(
			`\t⊘ ${vehicleId.padEnd(4, " ")}  course ${tripId} retirée : ${over ? "finie" : offRoute ? `hors tracé depuis ${Math.round((movedAt - lastOnRoute) / 60)} min` : `qui ne dessert pas le quai de "${destinationName}"`}.`,
		);
	}
	for (const { vehicleId, tripId, keptBy } of registry.dedupe(nowSeconds)) {
		dropped += 1;
		console.log(`\t⊘ ${vehicleId.padEnd(4, " ")}  course ${tripId} retirée : reprise par ${keptBy}.`);
	}

	// Une course que le feed publie avec un véhicule a son véhicule (cf. `useMissedTrips`) : on la lit
	// dans ce qui sort, toutes corrections faites — exemplaire du jour, ligne confirmée, mouvement
	// constaté, retour au dépôt écarté —, et non dans ce que la source raconte, qui prête volontiers à un
	// véhicule la course d'une autre ligne. Un véhicule dont seule la position est rafraîchie garde la
	// course déjà publiée. Celui qu'on situe en route vers le dernier arrêt, ou à quai, l'a finie.
	for (const { trip, currentStopSequence } of registry.publishable(nowSeconds).values()) {
		if (!trip?.tripId || !trip.startDate) continue;
		const terminus = staticGtfs.data.tripStopSequences.get(trip.tripId)?.at(-1)?.stopSequence;
		const atTerminus =
			terminus !== undefined && typeof currentStopSequence === "number" && currentStopSequence >= terminus;
		missedTrips.observeVehicle({ tripId: trip.tripId, date: trip.startDate }, atTerminus, nowSeconds);
	}
	// L'historique les lit au même endroit, et pour la même raison : c'est le véhicule publié qui a
	// réalisé la course, pas celui que la source lui prête. Les réseaux relayés s'y ajoutent tels qu'on
	// les publie ; leur flux ne nomme pas la journée de service, on la déduit comme pour TCAR (cf.
	// `resolveServiceRun`).
	const publishedRuns = [
		...[...registry.publishable(nowSeconds).values()].map((position) => {
			const { trip } = position;
			const run = trip?.tripId && trip.startDate ? { tripId: trip.tripId, date: trip.startDate } : undefined;
			return { position, run };
		}),
		...[...relayedNetworks.vehiclePositions(nowSeconds).values()].map((position) => {
			const tripId = position.trip?.tripId;
			const run = tripId ? resolveServiceRun(staticGtfs.data, candidateDays, tripId, nowSeconds) : undefined;
			return { position, run };
		}),
	];
	serviceHistory.observeVehicles(
		publishedRuns.flatMap(({ position, run }) => (run === undefined ? [] : observationOf(position, run))),
		nowSeconds,
	);
	// La timeline des véhicules retient exactement ce que sert `/vehicle-positions`, tous réseaux
	// confondus (cf. `publishedPositions`) : les positions de sortie, toutes corrections faites, véhicules
	// sans course compris — haut-le-pied, position seule rafraîchie (cf. `useVehicleTimeline`).
	const timeline = vehicleTimeline.record(
		timelineRecordsOf(
			[...publishedPositions(ALL_NETWORKS).values()].map((position) => {
				const { trip } = position;
				const run = !trip?.tripId
					? undefined
					: trip.startDate
						? { tripId: trip.tripId, date: trip.startDate }
						: resolveServiceRun(staticGtfs.data, candidateDays, trip.tripId, nowSeconds);
				return { position, run };
			}),
			candidateDays,
		),
		nowSeconds,
	);

	saveState(
		STATE_CACHE_PATH,
		{
			movements: movementTracker.snapshot(),
			vehicles: registry.snapshot(),
			lineLocks: lineLocks.snapshot(),
			locations: vehicleLocator.snapshot(),
			stopTimes: stopTimeMemory.snapshot(),
			missedTrips: missedTrips.snapshot(),
			freshestSaeRecords: [...freshestSaeRecord],
		},
		nowSeconds,
	);

	console.log(
		`✓ ${registry.publishable(nowSeconds).size} positions (${published} verified, ${refreshed} position-only, ${deadheads} deadheading, ${preferredPositions} located by the legacy feed, ${legacyTripCount} on its trip, ${records.length - legacyTripCount} on the SAE trip, ${unresolvedTrips} unresolved trips, ${staleRecords} stale records, ${outdatedRecords} older than already seen, ${undeparted} held at their origin, ${keptOnVoiture} kept on their voiture at a terminus, ${branchRescues} recalibrated on their destination, ${branchMismatches} contradicted by their destination, ${pullOutAttachments} attached to their pull-out, ${detourRelayClaims} relayed at a detour terminus, ${unprovenVehicles} never moved, ${frozenVehicles} motionless, ${awaitedVehicles} awaiting departure, ${untrackedLines} on untracked lines, ${unknownVehicles} never published, ${heldByLock} held by line lock, ${heldByOther} on a trip held by another vehicle, ${changingBlock} awaiting a block change (${unmannedVoitureClaims} onto an unmanned voiture, ${prematureClaims} onto a trip not yet due), ${finishedRuns} on a finished trip, ${regressions} back on a previous trip, ${handedOver} handed over at a terminus, ${awaitingHandover} silent since their handover, ${dropped} trips dropped, ${unlocated} unlocated, ${forgotten} forgotten; timeline: ${timeline.written} written in ${Math.round(timeline.elapsed)} ms).`,
	);
}

/**
 * La course sur laquelle recaler un véhicule dont la destination dément la course annoncée (cf.
 * {@link DESTINATION_STOPS}) : parmi celles de la ligne et du sens qui desservent le quai qu'elle
 * impose, celle dont l'horaire théorique, à l'endroit où le véhicule se projette sur son tracé, est le
 * plus proche de maintenant — un retard pesant moitié moins qu'une avance, le cas étant bien plus
 * courant. Il faut que l'écart reste dans {@link DESTINATION_RECALIBRATION}, que la course ne soit
 * pas finie, et qu'aucun autre véhicule ne la tienne, sauf à ce que sa propre destination la dément.
 *
 * `undefined` quand aucune ne convient : rien ne dit alors laquelle il assure.
 */
function recalibrateOnDestination(
	vehicleId: string,
	routeId: string,
	directionId: number,
	destinationName: string,
	position: GtfsRealtime.transit_realtime.IPosition,
	days: readonly ServiceDay[],
	nowSeconds: number,
): { run: ServiceRun; delay: number } | undefined {
	const required = destinationStop(routeId, directionId, destinationName);
	const { latitude, longitude } = position;
	if (required === undefined || typeof latitude !== "number" || typeof longitude !== "number") return undefined;

	const gtfs = staticGtfs.data;
	let best: { run: ServiceRun; delay: number; score: number } | undefined;
	for (const day of days) {
		for (const serviceId of day.services) {
			for (const tripId of gtfs.serviceTrips.get(serviceId) ?? []) {
				const meta = gtfs.trips.get(tripId);
				if (meta?.routeId !== routeId || meta.directionId !== directionId) continue;

				const stops = gtfs.tripStopSequences.get(tripId);
				const departure = gtfs.tripDepartures.get(tripId);
				const arrival = gtfs.tripArrivals.get(tripId);
				if (stops === undefined || departure === undefined || arrival === undefined) continue;
				if (!stops.some(({ stopId }) => stopId === required)) continue;
				// Grossièrement d'abord : bien des courses du jour sont loin de maintenant.
				if (
					nowSeconds < day.midnight + departure - HANDOVER_MAX_LAYOVER ||
					nowSeconds > day.midnight + arrival + DESTINATION_RECALIBRATION.late
				)
					continue;

				const shape = gtfs.shapes.get(meta.shapeId);
				const projection = shape === undefined ? undefined : projectOnShape(shape, { latitude, longitude });
				if (projection === undefined || projection.offset > MAX_SHAPE_OFFSET) continue;

				const scheduled = day.midnight + scheduledAt(stops, projection.distance);
				const delay = nowSeconds - scheduled;
				if (!Number.isFinite(delay)) continue;
				const atOrigin = projection.distance <= (stops[0]?.distance ?? 0) + STOPPED_AT_RADIUS;
				const allowedAdvance = atOrigin ? HANDOVER_MAX_LAYOVER : DESTINATION_RECALIBRATION.early;
				if (delay > DESTINATION_RECALIBRATION.late || -delay > allowedAdvance) continue;

				const run = { tripId, date: day.date };
				if (runIsOver(tripId, day.date, days, nowSeconds)) continue;
				const holder = registry.holderOf(tripId, day.date, vehicleId, nowSeconds);
				if (holder !== undefined && !contradictsDestination(gtfs, tripId, freshDestination(holder, nowSeconds)))
					continue;

				const score = delay >= 0 ? delay : -2 * delay;
				if (best === undefined || score < best.score) best = { run, delay, score };
			}
		}
	}
	return best === undefined ? undefined : { run: best.run, delay: best.delay };
}

/**
 * La course de mise en ligne d'un véhicule auquel la source annonce `announced` (cf.
 * {@link PULL_OUT_DESTINATIONS}), et si on la lui avait déjà attribuée. `undefined` quand l'annonce ne
 * relève pas d'une mise en ligne, ou qu'aucun départ ne convient.
 *
 *  - Déjà rattaché, sa course pas encore finie : il la garde contre toute annonce de l'autre sens, que
 *    sa girouette soit encore celle de la mise en ligne ou qu'on l'ignore ce relevé-ci — l'instantané
 *    SIRI, rechargé toutes les cinq minutes, n'a pas toujours le véhicule. Une autre girouette, celle
 *    de la course suivante au terminus, le rend aux règles ordinaires.
 *  - Sinon, sa girouette doit être celle d'une mise en ligne, et l'annonce dans l'autre sens : il est
 *    rattaché au départ que personne ne tient, de la ligne et du premier arrêt de la mise en ligne,
 *    dans la fenêtre {@link PULL_OUT_ATTACHMENT} — le plus proche s'il y en a plusieurs.
 */
function pullOutAttachment(
	vehicleId: string,
	announced: ServiceRun,
	destinationName: string,
	days: readonly ServiceDay[],
	nowSeconds: number,
): { run: ServiceRun; kept: boolean } | undefined {
	const gtfs = staticGtfs.data;
	const meta = gtfs.trips.get(announced.tripId);
	if (meta === undefined) return undefined;

	const attached = pullOuts.get(vehicleId);
	const current = registry.run(vehicleId);
	const arrival = attached === undefined ? undefined : runArrival(attached.tripId, attached.date, days);
	if (
		attached !== undefined &&
		current?.tripId === attached.tripId &&
		current.date === attached.date &&
		arrival !== undefined &&
		nowSeconds < arrival
	) {
		// La course suivante de sa voiture, que le SAE lui rend au terminus, n'est pas une annonce à
		// écarter : elle suit les règles ordinaires.
		if (voitureOf(announced.tripId, announced.date) === voitureOf(attached.tripId, attached.date)) return undefined;

		const attachedMeta = gtfs.trips.get(attached.tripId);
		const stillPullingOut =
			destinationName === "" || pullOutDestination(attachedMeta?.routeId ?? "", destinationName) !== undefined;
		if (stillPullingOut && attachedMeta?.directionId !== meta.directionId) return { run: attached, kept: true };
		return undefined;
	}

	const pullOut = pullOutDestination(meta.routeId, destinationName);
	if (pullOut === undefined || pullOut.directionId === meta.directionId) return undefined;

	let best: { run: ServiceRun; departure: number } | undefined;
	for (const day of days) {
		for (const serviceId of day.services) {
			for (const tripId of gtfs.serviceTrips.get(serviceId) ?? []) {
				const candidate = gtfs.trips.get(tripId);
				if (candidate?.routeId !== meta.routeId || candidate.directionId !== pullOut.directionId) continue;
				if (gtfs.tripStopSequences.get(tripId)?.[0]?.stopId !== pullOut.originStopId) continue;

				const scheduled = gtfs.tripDepartures.get(tripId);
				if (scheduled === undefined) continue;
				const departure = day.midnight + scheduled;
				if (departure < nowSeconds - PULL_OUT_ATTACHMENT.late || departure > nowSeconds + PULL_OUT_ATTACHMENT.lead)
					continue;
				if (best !== undefined && departure >= best.departure) continue;

				if (runIsOver(tripId, day.date, days, nowSeconds)) continue;
				if (registry.holderOf(tripId, day.date, vehicleId, nowSeconds) !== undefined) continue;
				best = { run: { tripId, date: day.date }, departure };
			}
		}
	}
	return best === undefined ? undefined : { run: best.run, kept: false };
}

/**
 * L'horaire théorique de la course à cette abscisse de son tracé, en secondes depuis minuit de sa
 * journée de service : interpolé entre les deux arrêts qui l'encadrent, borné au premier et au dernier.
 */
function scheduledAt(stops: readonly TripStop[], distance: number): number {
	const next = stops.findIndex((stop) => stop.distance >= distance);
	if (next <= 0) return (next === 0 ? stops[0] : stops.at(-1))?.arrival ?? 0;

	const from = stops[next - 1] as TripStop;
	const to = stops[next] as TripStop;
	const span = to.distance - from.distance;
	return span <= 0 ? to.arrival : from.arrival + ((to.arrival - from.arrival) * (distance - from.distance)) / span;
}

/** « 3 min de retard », « 1 min d'avance », « à l'heure ». */
function describeDelay(delay: number): string {
	const minutes = Math.round(Math.abs(delay) / 60);
	if (minutes === 0) return "à l'heure";
	return `${minutes} min ${delay > 0 ? "de retard" : "d'avance"}`;
}

/**
 * La voiture d'une course — son `block_id`, rapporté à sa journée de service : la même voiture n'est
 * pas le même service d'un jour à l'autre. `undefined` pour une course que le GTFS ne rattache à aucune
 * voiture, ou qu'il ne décrit pas.
 */
function voitureOf(tripId: string, date: string): string | undefined {
	const blockId = staticGtfs.data.trips.get(tripId)?.blockId;
	return blockId ? `${date}:${blockId}` : undefined;
}

/**
 * Retient, pour chaque voiture, les véhicules qu'on y publie en ce moment, et oublie ceux qu'on n'y a pas
 * vus depuis {@link VOITURE_CREW_MEMORY}.
 */
function recordCrews(nowSeconds: number) {
	for (const { vehicleId, tripId, date } of registry.assignments(nowSeconds)) {
		const voiture = voitureOf(tripId, date);
		if (voiture === undefined) continue;
		const crew = voitureCrews.get(voiture) ?? new Map<string, number>();
		crew.set(vehicleId, nowSeconds);
		voitureCrews.set(voiture, crew);
	}
	for (const [voiture, crew] of voitureCrews) {
		for (const [vehicleId, seenAt] of crew) if (nowSeconds - seenAt > VOITURE_CREW_MEMORY) crew.delete(vehicleId);
		if (crew.size === 0) voitureCrews.delete(voiture);
	}
}

/**
 * Vrai si un véhicule autre que `except` a été publié sur la voiture depuis moins de
 * {@link VOITURE_CREW_MEMORY} : elle roule, ou vient de rouler.
 */
function hasCrew(voiture: string | undefined, except?: string): boolean {
	const crew = voiture === undefined ? undefined : voitureCrews.get(voiture);
	return crew !== undefined && [...crew.keys()].some((vehicleId) => vehicleId !== except);
}

/**
 * Vrai si la position est au premier arrêt de la course, à {@link ORIGIN_RADIUS} près : le véhicule
 * l'attend à son terminus, ou en part. Faux pour une course dont on ignore le premier arrêt ou ses
 * coordonnées.
 */
function isAtOrigin(tripId: string, position: GtfsRealtime.transit_realtime.IPosition): boolean {
	const origin = staticGtfs.data.tripStopSequences.get(tripId)?.[0]?.stopId;
	const coordinates = origin === undefined ? undefined : staticGtfs.data.stopCoordinates.get(origin);
	return coordinates !== undefined && haversine(position, coordinates) <= ORIGIN_RADIUS;
}

/**
 * Vrai si le relevé place au-delà du deuxième arrêt de la course, de plus de {@link UNDEPARTED_RADIUS},
 * un véhicule qu'il dit encore à son premier arrêt (`currentStopSequence`) et qu'on avait laissé à ce
 * terminus (`lastPosition`, à {@link UNDEPARTED_RADIUS} près). Le relevé se contredit : la position est
 * celle, figée, que le SAE prête à une course qu'il ne suit pas encore (cf. `undepartedSnapshots`).
 *
 * Faux pour un véhicule qui n'attendait pas au terminus — il y vient du dépôt, d'où que ce soit — et
 * pour une course dont on ignore les deux premiers arrêts ou leurs coordonnées.
 */
function strayedFromOrigin(
	tripId: string,
	currentStopSequence: number | null | undefined,
	position: GtfsRealtime.transit_realtime.IPosition,
	lastPosition: GtfsRealtime.transit_realtime.IPosition,
): boolean {
	const [origin, second] = staticGtfs.data.tripStopSequences.get(tripId) ?? [];
	if (origin === undefined || second === undefined || currentStopSequence !== origin.stopSequence) return false;

	const originAt = staticGtfs.data.stopCoordinates.get(origin.stopId);
	const secondAt = staticGtfs.data.stopCoordinates.get(second.stopId);
	if (originAt === undefined || secondAt === undefined) return false;
	if (haversine(lastPosition, originAt) > UNDEPARTED_RADIUS) return false;

	return haversine(position, originAt) > haversine(secondAt, originAt) + UNDEPARTED_RADIUS;
}

/**
 * L'arrivée de la course à son terminus, en secondes epoch : la plus tardive de la théorique, posée sur
 * sa journée de service, et de celle qu'annoncent ses trip updates. `undefined` quand on ignore son
 * horaire, ou sa journée.
 */
function runArrival(tripId: string, date: string, days: readonly ServiceDay[]): number | undefined {
	const midnight = days.find((day) => day.date === date)?.midnight;
	const arrival = staticGtfs.data.tripArrivals.get(tripId);
	if (midnight === undefined || arrival === undefined) return undefined;

	const last = store.tripUpdates.get(`ET:${HOME_NETWORK}:${tripId.split(":").at(-1)}:${date}`)?.stopTimeUpdate?.at(-1);
	const announced = Number(last?.arrival?.time ?? last?.departure?.time ?? 0);
	return Math.max(midnight + arrival, announced);
}

/**
 * Vrai si la course est derrière le véhicule : son arrivée (cf. `runArrival`) est passée de plus de
 * {@link RUN_OVER_MARGIN}. Une course dont on ignore l'arrivée ne l'est jamais : rien ne permet de le dire.
 */
function runIsOver(tripId: string, date: string, days: readonly ServiceDay[], nowSeconds: number): boolean {
	const arrival = runArrival(tripId, date, days);
	return arrival !== undefined && nowSeconds > arrival + RUN_OVER_MARGIN;
}

/**
 * Vrai si `claimed` est une course de la même voiture que `current` qui part avant elle, et dont
 * l'arrivée est passée : le véhicule l'a achevée, il n'y revient pas (cf. `poll`).
 */
function precedesFinished(
	claimed: ServiceRun,
	current: ServiceRun,
	days: readonly ServiceDay[],
	nowSeconds: number,
): boolean {
	const voiture = voitureOf(claimed.tripId, claimed.date);
	if (voiture === undefined || voiture !== voitureOf(current.tripId, current.date)) return false;

	const departureOf = ({ tripId, date }: ServiceRun) => {
		const midnight = days.find((day) => day.date === date)?.midnight;
		const departure = staticGtfs.data.tripDepartures.get(tripId);
		return midnight === undefined || departure === undefined ? undefined : midnight + departure;
	};
	const claimedDeparture = departureOf(claimed);
	const currentDeparture = departureOf(current);
	if (claimedDeparture === undefined || currentDeparture === undefined || claimedDeparture >= currentDeparture)
		return false;

	const arrival = runArrival(claimed.tripId, claimed.date, days);
	return arrival !== undefined && nowSeconds > arrival;
}

/**
 * La course qui suit `run` dans sa voiture, la même journée : celle de la voiture qui part juste après
 * elle. `undefined` pour une course sans voiture, ou la dernière de la sienne.
 */
function nextRunOfVoiture(run: ServiceRun, days: readonly ServiceDay[]): ServiceRun | undefined {
	const gtfs = staticGtfs.data;
	const blockId = gtfs.trips.get(run.tripId)?.blockId;
	const day = days.find(({ date }) => date === run.date);
	const departure = gtfs.tripDepartures.get(run.tripId);
	if (!blockId || day === undefined || departure === undefined) return undefined;

	let next: { tripId: string; departure: number } | undefined;
	for (const serviceId of day.services) {
		for (const tripId of gtfs.serviceTrips.get(serviceId) ?? []) {
			if (gtfs.trips.get(tripId)?.blockId !== blockId) continue;
			const candidate = gtfs.tripDepartures.get(tripId);
			if (candidate === undefined || candidate <= departure) continue;
			if (next === undefined || candidate < next.departure) next = { tripId, departure: candidate };
		}
	}
	return next === undefined ? undefined : { tripId: next.tripId, date: run.date };
}

/**
 * La course de sa voiture qu'attend un véhicule à qui la source prête, à quai, le départ d'une autre
 * voiture (`claimed`) : la course qui suit `last`, la dernière qu'on lui a publiée, quand
 *
 *  - il a fini `last` : son arrivée est passée (cf. `runArrival`) ;
 *  - elle part, sur la même ligne et dans le même sens que `claimed`, du quai où il se trouve, qui est
 *    aussi celui de `claimed` (cf. {@link ORIGIN_RADIUS}) ;
 *  - elle n'est pas finie, et aucun autre véhicule ne la tient.
 *
 * `undefined` sinon : rien ne dit alors qu'il ne change pas de voiture pour de bon.
 */
function voitureContinuation(
	vehicleId: string,
	claimed: ServiceRun,
	last: ServiceRun | undefined,
	position: GtfsRealtime.transit_realtime.IPosition,
	days: readonly ServiceDay[],
	nowSeconds: number,
): ServiceRun | undefined {
	if (last === undefined) return undefined;
	const arrival = runArrival(last.tripId, last.date, days);
	if (arrival === undefined || nowSeconds < arrival) return undefined;

	const next = nextRunOfVoiture(last, days);
	if (next === undefined || next.tripId === claimed.tripId) return undefined;
	if (voitureOf(next.tripId, next.date) === voitureOf(claimed.tripId, claimed.date)) return undefined;

	const gtfs = staticGtfs.data;
	const nextMeta = gtfs.trips.get(next.tripId);
	const claimedMeta = gtfs.trips.get(claimed.tripId);
	if (
		nextMeta === undefined ||
		claimedMeta === undefined ||
		nextMeta.routeId !== claimedMeta.routeId ||
		nextMeta.directionId !== claimedMeta.directionId
	)
		return undefined;

	if (!isAtOrigin(claimed.tripId, position) || !isAtOrigin(next.tripId, position)) return undefined;
	if (runIsOver(next.tripId, next.date, days, nowSeconds)) return undefined;
	if (registry.holderOf(next.tripId, next.date, vehicleId, nowSeconds) !== undefined) return undefined;
	return next;
}

/**
 * La course suivante de sa voiture, sur laquelle basculer le véhicule qui vient d'arriver au terminus
 * de substitution de `run` (cf. `detourRelays`). `undefined` quand rien ne permet de l'y croire :
 *
 *  - la course n'est pas déviée, ou sa déviation garde le terminus : le dernier arrêt de l'itinéraire
 *    dévié est celui de l'horaire, et le SAE l'y reconnaît comme à l'ordinaire ;
 *  - le véhicule n'est pas à quai à ce dernier arrêt, ni au-delà (cf. `useVehicleLocator`) ;
 *  - sa voiture n'a pas de course suivante sur la même ligne, dans les {@link HANDOVER_MAX_LAYOVER} de
 *    l'arrivée théorique : elle s'arrête là, marque une pause, ou change de ligne ;
 *  - un autre véhicule tient déjà cette course-là.
 */
function detourTerminusRelay(
	vehicleId: string,
	run: ServiceRun,
	location: VehicleLocation | undefined,
	days: readonly ServiceDay[],
	nowSeconds: number,
): ServiceRun | undefined {
	if (location?.currentStatus !== GtfsRealtime.transit_realtime.VehiclePosition.VehicleStopStatus.STOPPED_AT)
		return undefined;

	const gtfs = staticGtfs.data;
	const end = detouredRun(store.detourItineraries, run.tripId, nowSeconds)?.itinerary.stops.at(-1);
	const terminus = gtfs.tripStopSequences.get(run.tripId)?.at(-1);
	if (end === undefined || terminus === undefined || end.stopId === terminus.stopId) return undefined;
	if (location.stopId !== end.stopId) return undefined;

	const next = nextRunOfVoiture(run, days);
	if (next === undefined || gtfs.trips.get(next.tripId)?.routeId !== gtfs.trips.get(run.tripId)?.routeId)
		return undefined;

	const scheduledArrival = gtfs.tripArrivals.get(run.tripId);
	const nextDeparture = gtfs.tripDepartures.get(next.tripId);
	if (
		scheduledArrival === undefined ||
		nextDeparture === undefined ||
		nextDeparture - scheduledArrival > HANDOVER_MAX_LAYOVER
	)
		return undefined;

	if (registry.holderOf(next.tripId, next.date, vehicleId, nowSeconds) !== undefined) return undefined;
	return next;
}

/**
 * La relève d'un véhicule que la source a perdu au bout de sa course, à l'un des terminus de
 * {@link HANDOVER_TERMINI} : la course suivante de sa voiture, et l'entrée qui l'y met à quai, au
 * premier arrêt. `undefined` quand rien ne permet de l'y croire :
 *
 *  - la course ne finit pas à l'un de ces terminus, ou le véhicule n'a pas été situé sur son dernier
 *    interarrêt — perdu plus tôt, rien ne dit qu'il est arrivé ;
 *  - son arrivée n'est pas passée (cf. `runArrival`) : il roule peut-être encore ;
 *  - sa voiture n'a pas de course suivante au départ du même terminus, dans les
 *    {@link HANDOVER_MAX_LAYOVER} — elle s'arrête là, ou marque une pause ;
 *  - un autre véhicule tient déjà cette course-là.
 *
 * Le véhicule reste ensuite dans le feed jusqu'à l'arrivée de cette course-là, au moins (cf.
 * `holdUntil`) — à quai, faute de position plus fraîche —, à moins que la source ne le retrouve en route.
 */
function handOverAtTerminus(
	vehicleId: string,
	run: ServiceRun,
	days: readonly ServiceDay[],
	nowSeconds: number,
): { run: ServiceRun; entity: GtfsRealtime.transit_realtime.IVehiclePosition } | undefined {
	const gtfs = staticGtfs.data;
	const meta = gtfs.trips.get(run.tripId);
	const terminus = HANDOVER_TERMINI.find(({ routeId }) => routeId === meta?.routeId);
	const stops = gtfs.tripStopSequences.get(run.tripId);
	const last = stops?.at(-1);
	if (meta === undefined || terminus === undefined || stops === undefined || last === undefined) return undefined;
	if (!terminus.stopIds.includes(last.stopId)) return undefined;

	const entity = registry.entity(vehicleId);
	const located = stops.findIndex(({ stopSequence }) => stopSequence === entity?.currentStopSequence);
	if (entity === undefined || located < stops.length - 2) return undefined;

	const arrival = runArrival(run.tripId, run.date, days);
	if (arrival === undefined || nowSeconds < arrival) return undefined;

	const scheduledArrival = gtfs.tripArrivals.get(run.tripId);
	const next = nextRunOfVoiture(run, days);
	const nextDeparture = next === undefined ? undefined : gtfs.tripDepartures.get(next.tripId);
	if (
		next === undefined ||
		nextDeparture === undefined ||
		scheduledArrival === undefined ||
		nextDeparture - scheduledArrival > HANDOVER_MAX_LAYOVER
	)
		return undefined;

	const nextMeta = gtfs.trips.get(next.tripId);
	const origin = gtfs.tripStopSequences.get(next.tripId)?.[0];
	if (nextMeta === undefined || origin === undefined || !terminus.stopIds.includes(origin.stopId)) return undefined;

	const holder = registry.holderOf(next.tripId, run.date, vehicleId, nowSeconds);
	if (holder !== undefined) {
		console.warn(
			`\t✘ ${vehicleId.padEnd(4, " ")}  ${meta.routeId.padEnd(10, " ")} — perdu au terminus, mais la course suivante de sa voiture, ${next.tripId}, est tenue par ${holder}.`,
		);
		return undefined;
	}

	const coordinates = gtfs.stopCoordinates.get(origin.stopId);
	return {
		run: { tripId: next.tripId, date: run.date },
		entity: {
			...entity,
			trip: {
				tripId: next.tripId,
				routeId: nextMeta.routeId,
				directionId: nextMeta.directionId,
				startTime: startTimeOf(gtfs, next.tripId),
				startDate: run.date,
				scheduleRelationship: GtfsRealtime.transit_realtime.TripDescriptor.ScheduleRelationship.SCHEDULED,
			},
			// À quai au premier arrêt de la course suivante : le GTFS dit sur lequel elle part, la source ne
			// le sait pas.
			position:
				coordinates === undefined
					? entity.position
					: { latitude: coordinates.latitude, longitude: coordinates.longitude },
			currentStopSequence: origin.stopSequence,
			stopId: origin.stopId,
			currentStatus: GtfsRealtime.transit_realtime.VehiclePosition.VehicleStopStatus.STOPPED_AT,
		},
	};
}

/**
 * Ce que l'historique des voitures retient d'une position publiée sur une course : le véhicule, le quai
 * où on le situe et son rang, s'il y est arrêté, et l'instant de la position (cf. `useServiceHistory`).
 */
function observationOf(
	position: GtfsRealtime.transit_realtime.IVehiclePosition,
	run: ServiceRun,
): VehicleObservation[] {
	const vehicleId = position.vehicle?.id?.split(":").at(-1);
	if (!vehicleId) return [];
	return [
		{
			run,
			vehicleId,
			stopId: position.stopId || null,
			stopSequence: typeof position.currentStopSequence === "number" ? position.currentStopSequence : null,
			stoppedAt: position.currentStatus === GtfsRealtime.transit_realtime.VehiclePosition.VehicleStopStatus.STOPPED_AT,
			timestamp: Number(position.timestamp ?? 0) || null,
		},
	];
}

/**
 * Ce que la timeline des véhicules retient de chaque position publiée (cf. `useVehicleTimeline`) : la
 * position, la course et sa voiture, l'arrêt de référence — celui où le véhicule est à quai, sinon le
 * dernier qu'il a laissé derrière lui —, son horaire théorique, et l'écart publié.
 *
 * L'écart se lit dans les trip updates publiés, à l'arrêt de référence : l'horaire qu'on y retient pour
 * un arrêt desservi est l'estimation faite juste avant le passage (cf. `useStopTimeMemory`), celui d'un
 * arrêt à quai, le départ annoncé. Faute de quoi, l'écart annoncé à l'arrêt suivant. Il se compte
 * contre l'horaire du GTFS, comme dans `backfillStops` : le champ `delay` de la source ne s'y prête pas.
 */
function timelineRecordsOf(
	published: readonly { position: GtfsRealtime.transit_realtime.IVehiclePosition; run: ServiceRun | undefined }[],
	days: readonly ServiceDay[],
): TimelineRecord[] {
	const gtfs = staticGtfs.data;
	const { VehicleStopStatus } = GtfsRealtime.transit_realtime.VehiclePosition;

	// Les trip updates publiés, par course et journée — à défaut de journée (réseaux relayés), par course.
	const tripUpdates = new Map<string, GtfsRealtime.transit_realtime.ITripUpdate>();
	for (const tripUpdate of store.tripUpdates.values()) {
		const tripId = tripUpdate.trip?.tripId;
		if (!tripId) continue;
		if (tripUpdate.trip?.startDate) tripUpdates.set(`${tripId}|${tripUpdate.trip.startDate}`, tripUpdate);
		if (!tripUpdates.has(tripId)) tripUpdates.set(tripId, tripUpdate);
	}

	return published.flatMap(({ position, run }) => {
		const vehicleId = position.vehicle?.id;
		const latitude = position.position?.latitude;
		const longitude = position.position?.longitude;
		if (!vehicleId || typeof latitude !== "number" || typeof longitude !== "number") return [];

		const record: TimelineRecord = {
			vehicleId,
			positionAt: Number(position.timestamp ?? 0) || null,
			latitude,
			longitude,
			bearing: typeof position.position?.bearing === "number" ? position.position.bearing : null,
			label: position.vehicle?.label || null,
			routeId: position.trip?.routeId || null,
			directionId: typeof position.trip?.directionId === "number" ? position.trip.directionId : null,
			tripId: position.trip?.tripId || null,
			serviceDate: run?.date ?? position.trip?.startDate ?? null,
			blockId: null,
			stopId: position.stopId || null,
			stopSequence: typeof position.currentStopSequence === "number" ? position.currentStopSequence : null,
			stopStatus: typeof position.currentStatus === "number" ? position.currentStatus : null,
			referenceStopId: null,
			scheduledAt: null,
			delay: null,
		};
		if (run === undefined) return [record];

		const meta = gtfs.trips.get(run.tripId);
		record.routeId ??= meta?.routeId ?? null;
		record.directionId ??= meta?.directionId ?? null;
		record.blockId = meta?.blockId || null;

		const stops = gtfs.tripStopSequences.get(run.tripId);
		const midnight = days.find((day) => day.date === run.date)?.midnight;
		const index = stops?.findIndex((stop) => stop.stopSequence === record.stopSequence) ?? -1;
		const current = stops?.[index];
		if (stops === undefined || current === undefined) {
			record.referenceStopId = record.stopId;
			return [record];
		}

		const stopped = record.stopStatus === VehicleStopStatus.STOPPED_AT;
		const reference = stopped || index === 0 ? current : (stops[index - 1] ?? current);
		record.referenceStopId = reference.stopId;
		if (midnight === undefined) return [record];
		record.scheduledAt = midnight + reference.arrival;

		const updates = (tripUpdates.get(`${run.tripId}|${run.date}`) ?? tripUpdates.get(run.tripId))?.stopTimeUpdate ?? [];
		const at = (stop: TripStop) =>
			updates.find((update) =>
				typeof update.stopSequence === "number"
					? update.stopSequence === stop.stopSequence
					: update.stopId === stop.stopId,
			);
		const announced = (
			update: GtfsRealtime.transit_realtime.TripUpdate.IStopTimeUpdate | undefined,
			leaving: boolean,
		) =>
			Number(
				(leaving
					? (update?.departure?.time ?? update?.arrival?.time)
					: (update?.arrival?.time ?? update?.departure?.time)) ?? 0,
			) || undefined;

		const atReference = announced(at(reference), true);
		const atNext = reference === current ? undefined : announced(at(current), false);
		record.delay =
			atReference !== undefined
				? atReference - record.scheduledAt
				: atNext !== undefined
					? atNext - (midnight + current.arrival)
					: null;
		return [record];
	});
}

/**
 * L'immobilité du véhicule, telle qu'elle s'écrit au journal : rien lorsqu'il vient de bouger, et le
 * temps qu'il lui reste à patienter lorsqu'une course l'attend encore.
 */
function describeStillness(movement: Movement, departsAt: number | undefined, nowSeconds: number): string {
	if (movement.kind !== "still") return "";
	if (departsAt === undefined || !awaitsDeparture(departsAt, nowSeconds)) return ", still";

	const minutes = Math.round((departsAt - nowSeconds) / 60);
	return minutes > 0 ? `, departs in ${minutes} min` : ", departing";
}

/** Le prochain arrêt localisé, tel qu'il s'écrit au journal. */
function describeLocation(location: VehicleLocation | undefined): string {
	if (location === undefined) return "arrêt inconnu";

	const { VehicleStopStatus } = GtfsRealtime.transit_realtime.VehiclePosition;
	const status =
		location.currentStatus === VehicleStopStatus.STOPPED_AT
			? "à quai"
			: location.currentStatus === VehicleStopStatus.INCOMING_AT
				? "approche"
				: "vers";

	const name =
		staticGtfs.data.stopNames.get(location.stopId) ?? detourStore.provisionalStops.get(location.stopId)?.name;
	// Un arrêt de substitution n'a pas de rang dans la course d'origine (cf. `ItineraryStop`).
	const rank = location.currentStopSequence === undefined ? "dévié" : `#${location.currentStopSequence}`;
	return `${status} ${name ?? location.stopId} ${rank}`;
}

/**
 * La source a-t-elle un vrai temps réel pour cette course TCAR ? Il faut que sa ligne en ait un (cf.
 * `REALTIME_LINES`), et que la course ne soit pas sous-traitée à TNI (cf. `isTniBlock`) : ses bus ne
 * sont pas dans le SAE TCAR. Une course que le GTFS statique ne connaît pas suit sa ligne.
 */
function hasSourceRealtime(lineId: string, tripId: string | null | undefined): boolean {
	return REALTIME_LINES.has(lineId) && !(tripId && isTniBlock(tripId));
}

/**
 * La course est-elle portée par une voiture TNI — `block_id` « TNI:06-1 » —, c'est-à-dire sous-traitée ?
 * Ses bus ne sont pas dans le temps réel TCAR, et ne le seront pas : ils relèveront de celui de TNI, le
 * jour où il existera. La course n'a donc ni véhicule publié depuis le SAE, ni trip update au-delà de
 * ses suppressions d'arrêt (cf. `hasSourceRealtime`), et n'est jamais constatée non honorée.
 */
function isTniBlock(tripId: string): boolean {
	return staticGtfs.data.trips.get(tripId)?.blockId.startsWith("TNI:") ?? false;
}

/**
 * La girouette du véhicule selon l'instantané SAE, ou une chaîne vide lorsqu'il l'ignore ou que son
 * relevé est périmé. L'instantané n'est rechargé que toutes les cinq minutes : la fraîcheur se
 * contrôle à la lecture, pas au chargement.
 */
function freshDestination(vehicleId: string, nowSeconds: number): string {
	const monitored = vehicleMonitoring.journeys?.get(vehicleId);
	if (monitored === undefined || nowSeconds - monitored.recordedAt > VERIFICATION_STALENESS) return "";
	return monitored.destinationName;
}

/**
 * Le départ de la course, en secondes epoch : celui qu'annoncent les trip updates dès qu'ils en
 * parlent, faute de quoi celui qu'inscrit le GTFS statique. Un véhicule mis à quai en avance sur une
 * course déjà retardée n'est pas en retard pour autant, et le seul horaire théorique le sortirait du
 * feed avant même son départ.
 *
 * L'horaire théorique se pose sur la journée de service de la course, et non sur celle qui le
 * placerait au plus près de maintenant : un véhicule garé sur sa course du matin passerait le soir
 * pour attendre celle de demain.
 *
 * `undefined` pour une course rattachée à aucune journée (cf. `resolveServiceRun`) : le véhicule
 * n'attend alors rien. De même pour une course qu'aucune des deux sources ne connaît — le GTFS
 * statique peut dater d'avant le service en cours.
 */
function departureOf(run: ServiceRun | undefined, days: readonly ServiceDay[]): number | undefined {
	if (run === undefined) return undefined;

	// Celui de cet exemplaire-là : après minuit, celui d'hier — parti — ne dit rien de celui du jour.
	const realtime = store.tripDepartures.get(tripRun(run.tripId, run.date));
	if (realtime !== undefined) return realtime;

	const midnight = days.find(({ date }) => date === run.date)?.midnight;
	const scheduled = staticGtfs.data.tripDepartures.get(run.tripId);
	return midnight === undefined || scheduled === undefined ? undefined : midnight + scheduled;
}

/** Un relevé à traiter : la course annoncée au véhicule, et la position qu'on en retient. */
type VehicleRecord = {
	/** Numéro de parc, « 6232 ». */
	vehicleId: string;
	/** Au format du flux SAE ; `trip` est la course retenue, Astuce ou SAE (cf. `legacyTrip`). */
	vehicle: GtfsRealtime.transit_realtime.IVehiclePosition;
	/**
	 * D'où vient la position qu'on publiera. Le flux SAE sort par moments des coordonnées aberrantes ;
	 * Astuce, lui, reste juste. On le préfère donc chaque fois qu'il a quelque chose d'assez frais à dire
	 * ({@link PREFERRED_POSITION_STALENESS}), et le SAE n'est plus qu'un repli. Tout ce qui suit ne
	 * connaît que ce relevé-là — position, date, péremption, mouvement.
	 */
	reading: {
		source: PositionSource;
		position: GtfsRealtime.transit_realtime.IPosition;
		timestamp: number;
	};
	/** La course vient d'Astuce, nommée d'après son propre GTFS puis rapportée au nôtre. */
	legacyTrip: boolean;
	/**
	 * Les autres courses que les sources prêtent au véhicule ce tour-ci, rapportées au GTFS publié :
	 * celles de ses autres entités SAE fraîches, et celle de l'autre flux. Elles ne servent qu'à
	 * remplacer une course que sa destination dément (cf. `contradictsDestination`).
	 */
	alternatives: { tripId: string; legacy: boolean }[];
};

/**
 * Les relevés du tour, un par véhicule, des deux flux confrontés.
 *
 * **La course vient d'Astuce** dès qu'il en a un relevé de moins de {@link LEGACY_TRIP_STALENESS}. Le
 * SAE prête et reprend les courses d'un relevé à l'autre ; Astuce, non. Mesuré le 2026-12-09 sur 1 h
 * (08:23–09:23 UTC, un relevé par 30 s) : 92 courses passées d'un véhicule à l'autre dans le flux SAE,
 * 87 véhicules revenus au moins une fois sur une course quittée ; une course et 11 véhicules dans
 * Astuce, ces derniers hésitant entre deux courses de leur ligne, sans les prendre à personne. Les deux
 * flux donnent la même course au même véhicule 93 fois sur 100.
 *
 * **Le SAE prend le relais** quand Astuce ne dit rien d'assez frais du véhicule — véhicule qu'il ignore,
 * relevé trop vieux, flux en panne ou figé (cf. `useVerificationFeed`). Astuce tombe bien plus souvent
 * et bien plus longtemps que le SAE : le relais se fait véhicule par véhicule, sans rien attendre, et
 * les gardes du relevé — voiture, titulaire de la course — amortissent le changement de source.
 *
 * Le seuil de la course est plus large que celui de la position : un relevé Astuce sur six a plus de
 * 2 min, un sur dix plus de 5 (relevés non réhorodatés, à quai surtout). À 2 min, la source de la course
 * changeait 557 fois par heure ; à 5, 278 fois. La course d'un relevé de 3 min vaut encore, sa position
 * non : celle-ci vient alors du SAE quand il en a une.
 *
 * Un relevé SAE plus ancien que ce que le SAE a déjà dit du véhicule est une entité figée qui ressort,
 * faute de mieux, le temps que sa course en cours revienne (cf. `freshestSaeRecord`) : il ne sert à rien,
 * ni course ni position, et le véhicule garde ce que le dernier relevé frais a posé. La mémoire est
 * tenue même quand Astuce a la main, pour que le relais n'en laisse pas passer une.
 *
 * La course d'Astuce est nommée d'après son propre GTFS : elle est rapportée au nôtre (cf.
 * `matchLegacyTrip`). Faute d'équivalent — ou tant que ce GTFS n'a pas pu être chargé —,
 * l'identifiant est pris tel quel : mieux vaut un véhicule sur une course incertaine que pas de
 * véhicule du tout.
 */
function vehicleRecords(
	feed: GtfsRealtime.transit_realtime.FeedMessage,
	nowSeconds: number,
): { records: VehicleRecord[]; outdated: number } {
	const sae = new Map<string, GtfsRealtime.transit_realtime.IVehiclePosition>();
	// Le flux SAE a une entité par course : un véhicule peut y figurer sous plusieurs, dont une seule est
	// retenue (cf. `currentVehicleRecords`). Les autres restent des recours.
	const saeTrips = new Map<string, Set<string>>();
	for (const { vehicle } of feed.entity ?? []) {
		const vehicleId = sourceVehicleId(vehicle?.vehicle?.id);
		const tripId = vehicle?.trip?.tripId;
		if (vehicleId === undefined || !tripId || nowSeconds - Number(vehicle?.timestamp ?? 0) > VEHICLE_STALENESS)
			continue;
		const trips = saeTrips.get(vehicleId) ?? new Set<string>();
		trips.add(tripId);
		saeTrips.set(vehicleId, trips);
	}
	let outdated = 0;
	for (const vehicle of currentVehicleRecords(feed)) {
		const vehicleId = sourceVehicleId(vehicle.vehicle?.id);
		if (vehicleId === undefined || !vehicle.position) continue;

		const recordedAt = Number(vehicle.timestamp ?? 0);
		if (recordedAt < (freshestSaeRecord.get(vehicleId) ?? 0)) {
			outdated += 1;
			continue;
		}
		freshestSaeRecord.set(vehicleId, recordedAt);
		sae.set(vehicleId, vehicle);
	}

	const records: VehicleRecord[] = [];
	for (const vehicleId of new Set([...sae.keys(), ...verificationFeed.verifiedVehicles.keys()])) {
		const fromSae = sae.get(vehicleId);
		const verified = verificationFeed.verifiedVehicles.get(vehicleId);
		const age = verified === undefined ? Number.POSITIVE_INFINITY : nowSeconds - verified.recordedAt;

		const reading =
			verified !== undefined && age <= PREFERRED_POSITION_STALENESS
				? ({ source: "astuce", position: verified.position, timestamp: verified.recordedAt } as const)
				: fromSae?.position
					? ({ source: "cityway", position: fromSae.position, timestamp: Number(fromSae.timestamp ?? 0) } as const)
					: undefined;
		// Ni position Astuce assez fraîche, ni relevé SAE : rien à situer ce tour-ci.
		if (reading === undefined) continue;

		const legacyTripId =
			verified?.tripId === undefined
				? undefined
				: (matchLegacyTrip(legacyGtfs.trips, staticGtfs.data, verified.tripId) ?? `${HOME_NETWORK}:${verified.tripId}`);
		const alternativesTo = (retained: string | null | undefined) => [
			...[...(saeTrips.get(vehicleId) ?? [])]
				.filter((tripId) => tripId !== retained)
				.map((tripId) => ({ tripId, legacy: false })),
			...(legacyTripId !== undefined && legacyTripId !== retained && age <= VERIFICATION_STALENESS
				? [{ tripId: legacyTripId, legacy: true }]
				: []),
		];

		if (verified === undefined || legacyTripId === undefined || age > LEGACY_TRIP_STALENESS) {
			if (fromSae !== undefined)
				records.push({
					vehicleId,
					vehicle: fromSae,
					reading,
					legacyTrip: false,
					alternatives: alternativesTo(fromSae.trip?.tripId),
				});
			continue;
		}

		const tripId = legacyTripId;
		records.push({
			vehicleId,
			vehicle: {
				trip: { tripId, routeId: verified.routeId, directionId: verified.directionId },
				vehicle: { id: `TCAR:Vehicle::${vehicleId}:LOC` },
				position: reading.position,
				timestamp: reading.timestamp,
				// Le rang que le SAE donne ne vaut que sur sa course : il sert à reconnaître une course au
				// départ (cf. `strayedFromOrigin`).
				currentStopSequence: fromSae?.trip?.tripId === tripId ? fromSae.currentStopSequence : undefined,
			},
			reading,
			legacyTrip: true,
			alternatives: alternativesTo(tripId),
		});
	}

	return { records, outdated };
}

/**
 * Le relevé du flux de vérification pour ce véhicule, ou `undefined` lorsqu'il l'ignore ou que son
 * relevé est périmé — les deux revenant au même, une source périmée ne confirmant rien.
 */
function freshVerification(vehicleId: string, nowSeconds: number): VerifiedVehicle | undefined {
	const verified = verificationFeed.verifiedVehicles.get(vehicleId);
	if (verified === undefined || nowSeconds - verified.recordedAt > VERIFICATION_STALENESS) return undefined;
	return verified;
}

async function pollTripUpdates() {
	try {
		// L'ancien GTFS-RT prend le relais du flux SAE, course par course : c'est lui qui alimente le feed
		// quand le SAE est en panne. Faute de l'un comme de l'autre, le relevé précédent est conservé.
		const [feed, legacyFeed] = await Promise.all([
			fetchFeed(TRIP_UPDATES_URL, "Trip updates"),
			fetchFeed(LEGACY_TRIP_UPDATES_URL, "Legacy trip updates"),
		]);
		if (feed === undefined && legacyFeed === undefined) return;

		const nowSeconds = Math.floor(Date.now() / 1000);

		store.tripUpdates.clear();
		stopTimeMemory.prune(nowSeconds);
		store.tripDepartures.clear();

		// Journées de service auxquelles une course annoncée peut appartenir. Le lendemain en fait partie :
		// une course de « 00:20 » annoncée dix minutes plus tôt relève déjà de la journée suivante, quand
		// le GTFS ne l'écrit pas « 24:20 » sur celle qui s'achève.
		const candidateDays = serviceDays(staticGtfs.data, [-1, 0, 1]);

		// Les courses dont le flux source parle : celles-là n'ont pas à être reconstruites depuis
		// l'horaire théorique, ce qu'il en annonce l'emportant toujours.
		const covered = new Set<string>();
		/** Les courses déjà reprises de l'ancien GTFS-RT, pour qu'il ne serve pas deux fois la même. */
		const legacyRuns = new Set<string>();
		/**
		 * Les courses TCAR à vrai temps réel que publient les sources, et si l'une d'elles y annonce un
		 * écart à l'horaire — la preuve qu'elles roulent (cf. `useMissedTrips`).
		 */
		const presentRuns = new Map<string, boolean>();
		/**
		 * Les courses des réseaux relayés qui annoncent un écart à l'horaire : elles roulent, et seul
		 * l'historique des voitures s'en sert — ces réseaux n'ont pas de constat de courses non honorées.
		 */
		const relayedDeviations: ServiceRun[] = [];
		/** L'entité sous laquelle chaque course TCAR des sources sort, pour la supprimer après coup. */
		const homeEntityIds = new Map<string, string>();

		// Passé le délai de reprise, ce que le SAE a publié d'une course n'empêche plus rien.
		for (const [run, updatedAt] of sourceTripUpdatedAt)
			if (nowSeconds - updatedAt > LEGACY_TAKEOVER_DELAY) sourceTripUpdatedAt.delete(run);
		/** Réseau → courses que sa source annonce et qui sortent dans le feed. */
		const sourceTrips = new Map<string, number>();
		let realtimeTrips = 0;
		let scheduleOnly = 0;
		let cancelledTrips = 0;
		let unresolvedTrips = 0;
		let legacyTrips = 0;
		let discardedLegacyTrips = 0;

		// Le flux TCAR, puis l'ancien GTFS-RT, puis les réseaux relayés : tous suivent le même chemin, le
		// GTFS les connaissant tous. Seul le tri des lignes sans vrai temps réel est propre à TCAR (cf.
		// `REALTIME_LINES`). L'ancien GTFS-RT passe après le flux SAE, qui l'emporte sur les courses dont
		// tous deux parlent (cf. `covered`) ; ses courses sont rapportées au GTFS publié avant d'entrer
		// (cf. `legacyTripUpdate`).
		const legacyEntities = (legacyFeed?.entity ?? []).flatMap(({ id, tripUpdate }) => {
			const converted = tripUpdate ? legacyTripUpdate(legacyGtfs.trips, staticGtfs.data, tripUpdate) : undefined;
			if (converted === undefined) discardedLegacyTrips += 1;
			return converted ? [{ network: HOME_NETWORK, id, tripUpdate: converted, legacy: true }] : [];
		});
		// Les courses que l'ancien GTFS-RT annonce sous leur propre nom. Il annonce parfois en même temps
		// celle d'une autre grille que la plus proche ramène à l'une d'elles : c'est alors l'annonce
		// directe qui fait foi.
		const legacyAnnounced = new Set(legacyEntities.map(({ tripUpdate }) => tripUpdate.trip?.tripId));

		const entities = [
			...(feed?.entity ?? []).flatMap(({ id, tripUpdate }) =>
				tripUpdate ? [{ network: HOME_NETWORK, id, tripUpdate, legacy: false }] : [],
			),
			...legacyEntities,
			...relayedNetworks
				.tripUpdates()
				.flatMap(({ network, tripUpdates }) =>
					tripUpdates.map((tripUpdate) => ({ network, id: tripUpdate.trip?.tripId ?? "", tripUpdate, legacy: false })),
				),
		];

		for (const entity of entities) {
			const { network } = entity;
			const tripId = entity.tripUpdate.trip?.tripId;

			// La course qui circule vraiment, et la journée de service dont elle relève — deux choses que le
			// flux dit mal. Il ne nomme pas la journée, quand les journées de service se chevauchent : après
			// minuit, celle d'hier est encore ouverte. Et il se trompe d'exemplaire de la course, le GTFS en
			// décrivant un par service qui l'assure. On tranche les deux sur l'horaire annoncé, et à défaut
			// d'horaire sur l'instant du relevé : le flux ne parle que de courses en train de rouler ou sur
			// le point de partir.
			//
			// Le `start_date` que le producteur déclare parfois lui-même n'est plus retenu : une source qui
			// se trompe de version de la course se trompe de journée par la même occasion.
			//
			// L'ancien GTFS-RT, lui, se trompe de grille, comme pour les positions : il annonce le dimanche des
			// courses du samedi. On se rabat alors sur la plus proche qui circule (cf. `resolveNearestRun`).
			const reference = announcedTime(entity.tripUpdate) ?? nowSeconds;
			const run = !tripId
				? undefined
				: entity.legacy
					? resolveNearestRun(staticGtfs.data, candidateDays, tripId, reference)
					: resolveServiceRun(staticGtfs.data, candidateDays, tripId, reference);

			// Faute de course qui circule, celle de l'ancien GTFS-RT est écartée : à la différence du flux SAE,
			// ce qu'il annonce hors de toute journée de service est faux, pas en avance sur le GTFS. Celle que
			// le flux SAE a déjà servie n'a pas à l'être une seconde fois, ni celle qu'il annonce lui-même
			// sous son propre nom (cf. `legacyAnnounced`).
			//
			// Une course que le flux SAE publie lui reste tant qu'il l'a mise à jour depuis moins de
			// {@link LEGACY_TAKEOVER_DELAY} : l'ancien GTFS-RT ne la reprend qu'au-delà, et remplace alors ce
			// que le SAE en dit encore, sous le même identifiant d'entité.
			if (entity.legacy) {
				if (
					run === undefined ||
					nowSeconds - (sourceTripUpdatedAt.get(tripRun(run.tripId, run.date)) ?? Number.NEGATIVE_INFINITY) <=
						LEGACY_TAKEOVER_DELAY ||
					legacyRuns.has(tripRun(run.tripId, run.date)) ||
					(run.tripId !== tripId && legacyAnnounced.has(run.tripId))
				) {
					discardedLegacyTrips += 1;
					continue;
				}
				if (tripId && run.tripId !== tripId) rebaseStops(entity.tripUpdate, tripId, run.tripId);
				legacyRuns.add(tripRun(run.tripId, run.date));
				legacyTrips += 1;
			}

			if (tripId && run === undefined) {
				unresolvedTrips += 1;
				console.warn(`\t✘ ${tripId} — aucune version rattachable à une journée de service, relayée telle quelle.`);
			}

			// Faute de rattachement, la course est relayée comme la source l'annonce : l'horaire théorique
			// peut être en retard sur le service en cours, et l'écarter ferait disparaître du feed une course
			// qui roule bel et bien.
			const resolvedTripId = run?.tripId ?? tripId;
			const startDate = run?.date;

			if (entity.tripUpdate?.trip) {
				entity.tripUpdate.trip.scheduleRelationship =
					GtfsRealtime.transit_realtime.TripDescriptor.ScheduleRelationship.SCHEDULED;
				entity.tripUpdate.trip.tripId = resolvedTripId;
				entity.tripUpdate.trip.startTime =
					(resolvedTripId ? startTimeOf(staticGtfs.data, resolvedTripId) : undefined) ??
					entity.tripUpdate.trip.startTime;
				entity.tripUpdate.trip.startDate = startDate;
				// Le flux ne renseigne jamais le sens : sans le GTFS statique, toute course passerait pour un
				// aller et les suppressions déclarées au retour ne s'appliqueraient à rien.
				entity.tripUpdate.trip.directionId =
					(resolvedTripId ? staticGtfs.data.trips.get(resolvedTripId)?.directionId : undefined) ?? 0;
			}

			const tripRouteId = entity.tripUpdate.trip?.routeId ?? "";
			const tripMeta = resolvedTripId ? staticGtfs.data.trips.get(resolvedTripId) : undefined;

			entity.tripUpdate.stopTimeUpdate?.forEach((stopTimeUpdate) => {
				stopTimeUpdate.scheduleRelationship =
					GtfsRealtime.transit_realtime.TripUpdate.StopTimeUpdate.ScheduleRelationship.SCHEDULED;
				// Un arrêt fusionné dans un autre, éclaté en un quai par ligne et par sens, ou remplacé course par
				// course par le quai où elle part vraiment, n'est plus celui que le GTFS donne à la course : sous
				// son ancien identifiant, il ne se rapprocherait d'aucun quai de l'horaire théorique — ni les
				// suppressions d'arrêt ni le consommateur du feed ne sauraient le situer.
				if (stopTimeUpdate.stopId)
					stopTimeUpdate.stopId = canonicalStopId(staticGtfs.data, stopTimeUpdate.stopId, {
						routeId: tripMeta?.routeId ?? tripRouteId,
						directionId: entity.tripUpdate.trip?.directionId ?? undefined,
						tripId: resolvedTripId ?? undefined,
						stopSequence: stopTimeUpdate.stopSequence ?? undefined,
					});
			});

			const realtime =
				network !== HOME_NETWORK || hasSourceRealtime(tripRouteId.split(":").at(-1) ?? "", resolvedTripId);

			// Le départ annoncé pour la course, avant que les suppressions d'arrêt ne remanient l'horaire.
			// Les lignes sans vrai temps réel n'y ont pas droit : la source y rebadge l'horaire théorique,
			// son « départ » n'en dirait pas plus que le GTFS statique.
			if (resolvedTripId && startDate && realtime) {
				const departure = announcedDeparture(entity.tripUpdate, resolvedTripId);
				if (departure !== undefined) store.tripDepartures.set(tripRun(resolvedTripId, startDate), departure);
			}

			// Les arrêts que la source a déjà quittés, mais dont l'heure théorique n'est pas encore venue :
			// une course en avance les retire de ses horaires, et le voyageur qui s'y présente à l'heure
			// retomberait sur le théorique, quand le véhicule est passé. On les lui rend avec ce qu'elle en
			// annonçait en dernier, d'où la mémoire tenue d'abord (cf. `backfillStops`). Après le départ
			// annoncé, qu'un horaire rendu au terminus ne doit pas fausser.
			//
			// Une course que le SAE a cessé de mettre à jour n'apprend rien à la mémoire : ses horaires
			// sont des prévisions périmées, qui écraseraient à chaque relevé ce que l'ancien GTFS-RT,
			// passé après lui, a annoncé de plus frais (cf. {@link LEGACY_TAKEOVER_DELAY}).
			const midnight = candidateDays.find((day) => day.date === startDate)?.midnight;
			if (network === HOME_NETWORK && realtime && resolvedTripId && startDate && midnight !== undefined) {
				const run = tripRun(resolvedTripId, startDate);

				// Ce que la course dit d'elle-même, avant que les arrêts rendus ne la complètent : un écart à
				// l'horaire théorique prouve qu'elle roule, son absence la laisse suspecte (cf. `useMissedTrips`).
				const deviates = deviatesFromSchedule(
					entity.tripUpdate,
					staticGtfs.data.tripStopSequences.get(resolvedTripId),
					midnight,
				);
				presentRuns.set(run, (presentRuns.get(run) ?? false) || deviates);

				const updatedAt = Number(entity.tripUpdate.timestamp ?? 0) || nowSeconds;
				if (entity.legacy || nowSeconds - updatedAt <= LEGACY_TAKEOVER_DELAY)
					rememberStopTimes(run, entity.tripUpdate, resolvedTripId, midnight);
				backfillStops(
					entity.tripUpdate,
					resolvedTripId,
					midnight,
					nowSeconds,
					entity.legacy ? LEGACY_BACKFILLED_STOPS : 0,
					(stopSequence) => stopTimeMemory.recall(run, stopSequence),
				);
			}

			if (
				network !== HOME_NETWORK &&
				resolvedTripId &&
				startDate &&
				midnight !== undefined &&
				deviatesFromSchedule(entity.tripUpdate, staticGtfs.data.tripStopSequences.get(resolvedTripId), midnight)
			)
				relayedDeviations.push({ tripId: resolvedTripId, date: startDate });

			if (resolvedTripId && startDate) {
				covered.add(tripRun(resolvedTripId, startDate));

				// La mise à jour est datée par le SAE lui-même : une course qu'il continue de publier sans plus la
				// rafraîchir vieillit comme une course qu'il a lâchée. Faute de date, c'est celle du relevé ; une
				// date à venir ne compte que pour maintenant.
				if (network === HOME_NETWORK && !entity.legacy) {
					const updatedAt = Number(entity.tripUpdate.timestamp ?? 0) || nowSeconds;
					sourceTripUpdatedAt.set(tripRun(resolvedTripId, startDate), Math.min(updatedAt, nowSeconds));
				}
			}

			// L'identifiant est celui de la course retenue, et non celui qu'annonce l'entité : la course a pu
			// être réappariée, et il désignerait alors l'exemplaire d'une autre journée. C'est le moule des
			// courses reconstruites depuis le théorique, pour que les deux ne puissent pas se dédoubler.
			//
			// Il porte la journée de service pour la même raison qu'elles : deux occurrences d'une même
			// course peuvent circuler ensemble — celle d'hier qui s'achève après minuit et celle
			// d'aujourd'hui qui part à « 25:10 » — et sous un identifiant nu, la seconde écraserait la
			// première.
			const tripEntityId = (resolvedTripId ?? entity.id).split(":").at(-1) ?? entity.id;
			const entityId = `ET:${network}:${tripEntityId}${startDate ? `:${startDate}` : ""}`;
			if (network === HOME_NETWORK && resolvedTripId && startDate)
				homeEntityIds.set(tripRun(resolvedTripId, startDate), entityId);

			// Annulée par une modification : ce que la source en dit ne tient plus, temps réel compris.
			if (
				resolvedTripId &&
				midnight !== undefined &&
				isCancelled(modificationIndex.cancelIndex, staticGtfs.data, resolvedTripId, midnight)
			) {
				declareCancelled(entity.tripUpdate);
				store.tripUpdates.set(entityId, entity.tripUpdate);
				sourceTrips.set(network, (sourceTrips.get(network) ?? 0) + 1);
				cancelledTrips += 1;
				continue;
			}

			// Les suppressions se jaugent au passage de la course aux bornes de chaque tronçon dévié ;
			// faute de connaître sa journée de service, à son départ, et faute de celui-ci, à l'instant du
			// relevé.
			const departure = resolvedTripId ? staticGtfs.data.tripDepartures.get(resolvedTripId) : undefined;
			const departsAt = midnight !== undefined && departure !== undefined ? midnight + departure : nowSeconds;
			applySkippedStops(
				entity.tripUpdate,
				tripRouteId,
				modificationIndex.skipIndex,
				staticGtfs.data,
				midnight,
				Temporal.Instant.fromEpochMilliseconds(departsAt * 1000),
			);

			// Ligne sans vrai temps réel : on ne relaie pas ses horaires, seulement l'existence de la course
			// et ses suppressions d'arrêt — la forme même que prennent les courses reconstruites.
			if (realtime) {
				realtimeTrips += 1;
			} else {
				// Ni temps réel ni suppression : la course se réduirait au NO_DATA de son premier arrêt, qui
				// n'apprend rien de plus que l'horaire théorique. Sauf supprimée à la main : elle sort alors
				// supprimée (cf. `homeEntityIds`), le théorique ne la reconstruisant pas — la source la couvre.
				const cancelled =
					network === HOME_NETWORK &&
					!!resolvedTripId &&
					!!startDate &&
					missedTrips.isCancelled(resolvedTripId, startDate);
				if (!hasSkippedStops(entity.tripUpdate) && !cancelled) continue;
				declareNoRealtime(
					entity.tripUpdate,
					resolvedTripId ? staticGtfs.data.tripStopSequences.get(resolvedTripId) : undefined,
				);
				scheduleOnly += 1;
			}

			store.tripUpdates.set(entityId, entity.tripUpdate);
			sourceTrips.set(network, (sourceTrips.get(network) ?? 0) + 1);
		}

		// Les courses qui ne circulent pas faute de matériel. Le constat ne se fait que sur un flux SAE
		// qui a répondu ce tour-ci, frais et non vide : faute de quoi toutes passeraient pour absentes. Le
		// départ et l'arrivée sont ceux qu'annoncent les trip updates tout juste relevés, à défaut les
		// théoriques : une course qui part en retard n'est pas orpheline à l'heure.
		const { detected, paused, orphansPaused } = missedTrips.evaluate({
			departsAt: (run) => departureOf(run, candidateDays),
			arrivesAt: (run) => runArrival(run.tripId, run.date, candidateDays),
			tripFeedHealthy: isFreshFeed(feed, nowSeconds),
			judged: (tripId, midnight) =>
				hasSourceRealtime(staticGtfs.data.trips.get(tripId)?.routeId.split(":").at(-1) ?? "", tripId) &&
				!isCancelled(modificationIndex.cancelIndex, staticGtfs.data, tripId, midnight),
			// Une course sous-traitée à TNI n'est jamais jugée, et un constat déjà fait sur elle tombe.
			exempt: (tripId) => isTniBlock(tripId),
			nowSeconds,
		});
		for (const trip of detected) console.log(`\t➔ ${describeMissedTrip(trip)}`);

		// Celles que les sources publient encore sortent supprimées sous leur propre entité ; les absentes
		// le sont parmi les courses reconstruites depuis l'horaire théorique.
		for (const [run, entityId] of homeEntityIds) {
			const tripUpdate = store.tripUpdates.get(entityId);
			const { tripId, date } = splitRun(run);
			if (tripUpdate === undefined || !missedTrips.isCancelled(tripId, date)) continue;
			declareCancelled(tripUpdate);
		}

		// L'historique des voitures suit : la journée planifiée — un GTFS rechargé la réécrit —, les courses
		// qui annoncent un écart à l'horaire, celles qui manquent, celles qu'une modification annule.
		serviceHistory.plan(nowSeconds);
		serviceHistory.observeRealtime(
			[...[...presentRuns].flatMap(([run, deviates]) => (deviates ? [splitRun(run)] : [])), ...relayedDeviations],
			nowSeconds,
		);
		// Une course supprimée d'avance n'a pas encore manqué : l'historique ne l'apprend qu'orpheline.
		serviceHistory.recordMisses(missedTrips.list().filter(({ reason }) => reason !== "anticipated"));
		serviceHistory.recordCancellations(
			(tripId, midnight) => isCancelled(modificationIndex.cancelIndex, staticGtfs.data, tripId, midnight),
			nowSeconds,
		);

		// Toutes les autres courses des vingt-quatre heures à venir qui n'ont pas fini de circuler : le
		// flux source les ignore, l'horaire théorique les connaît (cf. `scheduledTripUpdates`).
		const scheduled = scheduledTripUpdates(
			staticGtfs.data,
			modificationIndex.skipIndex,
			modificationIndex.cancelIndex,
			covered,
			missedTrips.isCancelled,
			nowSeconds,
		);
		for (const [id, tripUpdate] of scheduled) store.tripUpdates.set(id, tripUpdate);

		const missedCounts = missedTrips.counts(nowSeconds);
		console.log(
			`✓ ${store.tripUpdates.size} trip updates (${[...sourceTrips].map(([network, count]) => `${count} ${network}`).join(", ")} from sources; ${realtimeTrips} realtime, ${scheduleOnly} source without realtime, ${cancelledTrips} source cancelled, ${scheduled.size} rebuilt from schedule, ${store.tripDepartures.size} departures announced, ${unresolvedTrips} unresolved trips, ${legacyTrips} relayed from the legacy feed, ${discardedLegacyTrips} legacy trips discarded, ${missedCounts.cancelled} missed (${missedCounts.ongoing} in progress${missedCounts.upcoming > 0 ? `, ${missedCounts.upcoming} upcoming` : ""}${missedCounts.anticipated > 0 ? `, ${missedCounts.anticipated} anticipated` : ""})${missedCounts.restored > 0 ? ` + ${missedCounts.restored} restored` : ""}${missedCounts.suspended > 0 ? ` + ${missedCounts.suspended} suspended` : ""}${paused ? ", missed-trip detection paused" : orphansPaused ? ", missed-trip detection paused (no vehicle updated)" : ""}).`,
		);

		rebuildDetourEntities();
	} catch (cause) {
		console.error("✘ Trip updates poll error:", cause);
	} finally {
		// Même un relevé en échec a pu toucher au store : c'est ce qui est servi qui se date.
		stampTripUpdates();
	}
}

/**
 * Date les trip updates de chaque réseau, avec les modifications qui les accompagnent : leur date ne
 * bouge que si leur contenu a changé depuis le dernier relevé (cf. `changes`).
 */
function stampTripUpdates() {
	feedGeneratedAt.tripUpdates = Math.floor(Date.now() / 1000);
	for (const network of ALL_NETWORKS) {
		const networks = new Set([network]);
		changes.stamp(`trip-updates:${network}`, [[...publishedTripUpdates(networks)], publishedDetourEntities(networks)]);
	}
}

/** Date les infos trafic de chaque réseau, comme `stampTripUpdates` les trip updates. */
function stampAlerts() {
	dropStaleImpacts();
	feedGeneratedAt.serviceAlerts = Math.floor(Date.now() / 1000);
	for (const network of ALL_NETWORKS) {
		changes.stamp(`service-alerts:${network}`, publishedAlerts(new Set([network])));
	}
}

/**
 * L'impact qu'une info trafic reçoit du flux, sous sa forme canonique : celle que l'on republie, et à
 * laquelle se compare un impact réécrit.
 */
function receivedImpact(alert: GtfsRealtime.transit_realtime.IAlert | null | undefined) {
	return canonicalImpact(informedEntities(alert?.informedEntity ?? []), (routeId) =>
		(staticGtfs.data.routeDirections.get(routeId) ?? []).map((direction) => direction.directionId),
	);
}

/**
 * Abandonne les impacts réécrits des infos trafic dont le flux a changé l'impact (cf.
 * `dropStaleImpacts`) — l'impact reçu étant celui que l'on republierait sans réécriture.
 */
function dropStaleImpacts() {
	const received = new Map(
		serviceAlerts.entities.map(({ alertNumber, entity }) => [alertNumber, impactKey(receivedImpact(entity.alert))]),
	);
	const dropped = detourStore.dropStaleImpacts(received);

	// Une alerte traitée qui change à la source est à reprendre.
	const unchecked = detourStore.dropStaleChecks(
		new Map(
			serviceAlerts.entities.flatMap(({ alertNumber, entity }) =>
				entity.alert ? [[alertNumber, alertSourceKey(entity.alert)] as const] : [],
			),
		),
	);
	if (unchecked.length > 0) console.log(`➔ Alerts ${unchecked.join(", ")}: source changed, back to unchecked.`);

	if (dropped.length === 0) return;
	console.log(`➔ Alerts ${dropped.join(", ")}: received impact changed, rewritten impact dropped.`);
	modificationIndex.reindex();
}

let unpublicationTimer: NodeJS.Timeout | undefined;

/**
 * Arme la dépublication programmée la plus proche des infos trafic créées à la main : à l'échéance, elle
 * sort du flux et repasse en brouillon (cf. `unpublishDue`), et ce qu'elle activait cesse. Une minuterie
 * à la seconde plutôt qu'une ronde : un client qui interroge avec If-Modified-Since doit voir le flux
 * changer dès l'échéance. `setTimeout` ne tient pas plus de 24,8 jours : au-delà, elle se réarme en route.
 */
function scheduleUnpublication() {
	clearTimeout(unpublicationTimer);
	const pending = [...detourStore.customAlerts.values()].flatMap(({ unpublishAt }) =>
		unpublishAt === null ? [] : [unpublishAt],
	);
	if (pending.length === 0) return;

	const delay = Math.max(0, Math.min(Math.min(...pending) * 1000 - Date.now(), 2 ** 31 - 1));
	unpublicationTimer = setTimeout(() => {
		try {
			const unpublished = detourStore.unpublishDue(Math.floor(Date.now() / 1000));
			if (unpublished.length > 0) {
				console.log(`➔ Alerts ${unpublished.join(", ")}: scheduled unpublication reached, unpublished.`);
				modificationIndex.reindex();
				rebuildDetourEntities();
				stampTripUpdates();
				stampAlerts();
			}
		} catch (cause) {
			// L'échéance reste due : se réarmer tout de suite tournerait en boucle.
			console.error("✘ Scheduled unpublication failed, retrying in a minute:", cause);
			unpublicationTimer = setTimeout(scheduleUnpublication, 60_000);
			return;
		}
		scheduleUnpublication();
	}, delay);
}

/**
 * Réassemble les entités des déviations déclarées. Appelée à chaque relevé — les journées de service
 * tournent, les courses finissent de circuler — et juste après un enregistrement depuis l'interface,
 * pour que ce qu'on vient de saisir soit dans le feed suivant et non vingt secondes plus tard.
 *
 * Elle ne touche à rien d'autre que `store.detourEntities` et `store.detourItineraries` : une
 * déclaration incomplète ou une shape qui ne se recoud pas se traduit par des entités en moins, jamais
 * par un feed en échec.
 */
function rebuildDetourEntities() {
	try {
		const { entities, itineraries } = buildDetourEntities(
			staticGtfs.data,
			modificationIndex.modifications,
			modificationIndex.cancelIndex,
			missedTrips.isCancelled,
			detourStore.provisionalStops,
			Math.floor(Date.now() / 1000),
		);
		store.detourEntities = entities;
		store.detourItineraries = itineraries;
		feedGeneratedAt.tripModifications = Math.floor(Date.now() / 1000);
	} catch (cause) {
		console.error("✘ Failed to build detour entities:", cause);
	}
}

/**
 * Le relevé d'un flux SAE permet-il de constater qu'une course manque ? Il faut qu'il ait répondu,
 * avec des entités, et que sa date ne soit pas figée (cf. {@link MISSED_TRIP_FEED_STALENESS}).
 */
function isFreshFeed(feed: GtfsRealtime.transit_realtime.FeedMessage | undefined, nowSeconds: number): boolean {
	if (feed === undefined || feed.entity.length === 0) return false;
	return nowSeconds - Number(feed.header?.timestamp ?? 0) <= MISSED_TRIP_FEED_STALENESS;
}

/** Une course non honorée, telle qu'elle s'écrit au journal. */
function describeMissedTrip({ tripId, reason }: MissedTrip): string {
	const meta = staticGtfs.data.trips.get(tripId);
	const departure = staticGtfs.data.tripDepartures.get(tripId);
	const clock =
		departure === undefined
			? "?"
			: `${String(Math.floor(departure / 3600)).padStart(2, "0")}:${String(Math.floor((departure % 3600) / 60)).padStart(2, "0")}`;
	const line = meta === undefined ? "?" : (staticGtfs.data.routeNames.get(meta.routeId) ?? meta.routeId);
	const why =
		reason === "manual"
			? "supprimée à la main"
			: reason === "anticipated"
				? "voiture non honorée sur une course précédente"
				: "sans véhicule rattaché";
	return `${tripId} (${line} ${clock} → ${meta?.headsign ?? "?"}) non honorée : ${why}.`;
}

/**
 * Le GTFS-RT publié à cette adresse, ou `undefined` s'il n'a pas pu être relevé — y compris dans les
 * {@link FEED_FETCH_TIMEOUT} : la borne couvre la réponse entière, corps compris.
 */
async function fetchFeed(url: string, label: string): Promise<GtfsRealtime.transit_realtime.FeedMessage | undefined> {
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(FEED_FETCH_TIMEOUT) });
		if (!response.ok || response.status === 204) {
			console.error(`✘ ${label} fetch failed (HTTP ${response.status}).`);
			return undefined;
		}

		return GtfsRealtime.transit_realtime.FeedMessage.decode(Buffer.from(await response.arrayBuffer()));
	} catch (cause) {
		console.error(`✘ ${label} fetch failed:`, cause);
		return undefined;
	}
}

/**
 * Reporte les arrêts d'un trip update sur une autre course, d'après leur quai : la course retenue à
 * la place de celle qu'annonçait la source (cf. `resolveNearestRun`) part et arrive aux mêmes quais,
 * mais ne dessert pas forcément les mêmes entre les deux, ni au même rang. Un arrêt qu'elle ne
 * dessert pas est écarté. Les quais se cherchent dans l'ordre, pour qu'une ligne qui repasse par le
 * même ne le confonde pas avec son second passage.
 *
 * Deux quais que le GTFS attribue course par course à la place d'un même arrêt (cf.
 * `StaticGtfs.platformStops`) se valent : l'arrêt prend alors le quai de la course retenue.
 */
function rebaseStops(tripUpdate: GtfsRealtime.transit_realtime.ITripUpdate, fromTripId: string, tripId: string) {
	const gtfs = staticGtfs.data;
	const schedule = gtfs.tripStopSequences.get(tripId) ?? [];
	let from = 0;

	tripUpdate.stopTimeUpdate = (tripUpdate.stopTimeUpdate ?? []).flatMap((stopTimeUpdate) => {
		if (!stopTimeUpdate.stopId) return [];
		const cited = sourceStopId(gtfs, stopTimeUpdate.stopId, fromTripId, stopTimeUpdate.stopSequence);
		const index = schedule.findIndex(
			({ stopId, stopSequence }, i) => i >= from && sourceStopId(gtfs, stopId, tripId, stopSequence) === cited,
		);
		if (index === -1) return [];

		from = index + 1;
		const stop = schedule[index] as TripStop;
		return [{ ...stopTimeUpdate, stopSequence: stop.stopSequence, stopId: stop.stopId }];
	});
}

/**
 * Retient l'horaire que la source annonce pour chaque arrêt de la course (cf. `useStopTimeMemory`),
 * jusqu'à {@link STOP_TIME_RETENTION} après la fin de la course — théorique ou annoncée, la plus
 * tardive des deux : ses arrêts desservis se publient tant qu'elle circule. Un arrêt sans horaire
 * n'apprend rien : il n'est pas retenu.
 */
function rememberStopTimes(
	run: string,
	tripUpdate: GtfsRealtime.transit_realtime.ITripUpdate,
	tripId: string,
	midnight: number,
) {
	const announced = (tripUpdate.stopTimeUpdate ?? []).flatMap(({ stopSequence, stopId, arrival, departure }) => {
		const arrivalTime = Number(arrival?.time ?? 0) || undefined;
		const departureTime = Number(departure?.time ?? 0) || undefined;
		if (typeof stopSequence !== "number" || !stopId || (arrivalTime === undefined && departureTime === undefined))
			return [];
		return [{ stopSequence, stopId, arrival: arrivalTime, departure: departureTime }];
	});

	const end = Math.max(
		...(staticGtfs.data.tripStopSequences.get(tripId) ?? []).map(({ arrival }) => midnight + arrival),
		...announced.map(({ arrival, departure }) => Math.max(arrival ?? 0, departure ?? 0)),
	);

	stopTimeMemory.remember(
		run,
		announced.map(({ stopSequence, ...stopTime }) => {
			const remembered: RememberedStopTime = { ...stopTime, keepUntil: end + STOP_TIME_RETENTION };
			return [stopSequence, remembered] as const;
		}),
	);
}

/**
 * Rend à la course les arrêts qui précèdent le premier qu'annonce la source. Tous ceux dont on a
 * retenu un horaire (`recall`) sont rendus avec lui : l'estimation faite juste avant le passage, qui
 * date le passage du véhicule à chacun des arrêts qu'il a desservis.
 *
 * Faute d'en avoir jamais reçu — premier relevé de la course, ou arrêt que la source a sauté —, il
 * n'est rendu, avec le retard ou l'avance du premier arrêt annoncé, que s'il en a besoin :
 *
 *  - son heure théorique n'est pas encore venue. Une course en avance l'a déjà desservi et la source
 *    n'en parle plus ; sans lui, le voyageur qui s'y présente à l'heure se verrait promettre le
 *    passage théorique d'un véhicule déjà reparti. Son horaire, désormais passé, dit au contraire
 *    qu'il l'est ;
 *  - il est l'un des `nearby` qui précèdent immédiatement. L'ancien GTFS-RT passe à l'arrêt suivant
 *    dès que le véhicule arrive au sien : celui où il se trouve encore, portes ouvertes, n'aurait
 *    sinon plus d'horaire (cf. {@link LEGACY_BACKFILLED_STOPS}).
 *
 * Ce retard se déduit de l'horaire annoncé et de l'horaire théorique du GTFS publié, posé sur la
 * journée de service de la course (`midnight`). Le champ `delay` de la source ne s'y prête pas : il
 * manque parfois, et l'ancien GTFS-RT le compte sur une autre base que ce GTFS. Pour la même raison,
 * les arrêts rendus n'en portent pas — seulement l'horaire.
 */
function backfillStops(
	tripUpdate: GtfsRealtime.transit_realtime.ITripUpdate,
	tripId: string,
	midnight: number,
	nowSeconds: number,
	nearby: number,
	recall: (stopSequence: number) => RememberedStopTime | undefined,
) {
	const schedule = staticGtfs.data.tripStopSequences.get(tripId);
	const first = tripUpdate.stopTimeUpdate?.[0];
	if (schedule === undefined || first === undefined) return;

	const index = schedule.findIndex(({ stopSequence }) => stopSequence === first.stopSequence);
	if (index <= 0) return;

	const announced = Number(first.arrival?.time ?? first.departure?.time ?? 0);
	const scheduled = schedule[index]?.arrival;
	const delay = announced === 0 || scheduled === undefined ? undefined : announced - (midnight + scheduled);

	const backfilled = schedule.slice(0, index).flatMap(({ stopSequence, stopId, arrival }, i) => {
		const remembered = recall(stopSequence);
		if (remembered?.stopId === stopId) {
			return [
				{
					stopSequence,
					stopId,
					arrival: { time: remembered.arrival ?? remembered.departure },
					departure: { time: remembered.departure ?? remembered.arrival },
				},
			];
		}

		if (delay === undefined || (i < index - nearby && midnight + arrival < nowSeconds)) return [];
		const event = { time: midnight + arrival + delay };
		return [{ stopSequence, stopId, arrival: event, departure: event }];
	});

	tripUpdate.stopTimeUpdate = [...backfilled, ...(tripUpdate.stopTimeUpdate ?? [])];
}

/**
 * Le premier horaire que le flux annonce pour cette course, en secondes epoch, ou `undefined` s'il
 * n'en annonce aucun. N'importe lequel de ses arrêts fait l'affaire pour la rapporter à sa journée de
 * service : tous tombent dans le même créneau de quelques dizaines de minutes, et les journées
 * candidates sont distantes de vingt-quatre heures.
 */
function announcedTime(tripUpdate: GtfsRealtime.transit_realtime.ITripUpdate): number | undefined {
	for (const stopTimeUpdate of tripUpdate.stopTimeUpdate ?? []) {
		const time = Number(stopTimeUpdate.departure?.time ?? stopTimeUpdate.arrival?.time ?? 0);
		if (time > 0) return time;
	}

	return undefined;
}

/**
 * Le départ annoncé pour cette course, en secondes epoch, ou `undefined` lorsque le flux n'en parle
 * pas : une course déjà partie perd ses premiers arrêts, et l'horaire du suivant ne dit pas quand
 * elle a démarré. C'est sans conséquence — un véhicule en course n'attend plus rien.
 */
function announcedDeparture(tripUpdate: GtfsRealtime.transit_realtime.ITripUpdate, tripId: string): number | undefined {
	const first = tripUpdate.stopTimeUpdate?.[0];
	if (first === undefined) return undefined;

	// Le rang du premier arrêt selon l'horaire théorique, et à défaut celui que le GTFS impose.
	const origin = staticGtfs.data.tripStopSequences.get(tripId)?.[0]?.stopSequence ?? 1;
	if (first.stopSequence !== origin) return undefined;

	const departure = Number(first.departure?.time ?? first.arrival?.time ?? 0);
	return departure === 0 ? undefined : departure;
}

let tripUpdatesPoll: Promise<void> | undefined;

/**
 * Relève les trip updates, ou rejoint le relevé en cours : la ronde et l'interface — un
 * rétablissement doit se voir dans le feed sans attendre la ronde — ne se marchent pas dessus.
 */
function refreshTripUpdates(): Promise<void> {
	tripUpdatesPoll ??= pollTripUpdates().finally(() => {
		tripUpdatesPoll = undefined;
	});
	return tripUpdatesPoll;
}

setInterval(poll, VEHICLE_POSITIONS_INTERVAL);
setInterval(refreshTripUpdates, TRIP_UPDATES_INTERVAL);
// Une échéance passée pendant que le service était arrêté se rattrape aussitôt.
scheduleUnpublication();
await poll();
await refreshTripUpdates();
