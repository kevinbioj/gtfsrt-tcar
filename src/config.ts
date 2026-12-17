import type { RelayedNetwork } from "./gtfs-rt/use-relayed-networks.js";

/**
 * Lignes TCAR dont le temps réel de la source est authentique, hormis les courses sous-traitées à TNI :
 * celles dont la voiture est une voiture TNI (`block_id` « TNI:06-1 »), dont les bus ne sont pas dans
 * le SAE TCAR — tous les doublages, et les lignes 10 et 43 le samedi. Elles relèveront du temps réel de
 * TNI, le jour où il existera (cf. `isTniBlock`). Ailleurs, la source rebadge l'horaire théorique en temps réel :
 * ses véhicules ne sont jamais publiés — tout au plus rafraîchit-on la position d'un véhicule déjà
 * connu — et ses trip updates sont réduits aux seules suppressions d'arrêt (cf. `keepOnlySkippedStops`).
 *
 * Les réseaux relayés (cf. {@link RELAYED_NETWORKS}) n'y sont pas soumis : leur temps réel passe tel
 * quel, sur toutes leurs lignes.
 */
export const REALTIME_LINES = new Set([
	"90",
	"91",
	"92",
	"93",
	"94",
	"95",
	"01",
	"02",
	"03",
	"04",
	"05",
	"07",
	"08",
	"10",
	"11",
	"15",
	"20",
	"22",
	"41",
	"43",
	"98",
]);

export const PORT = 3000;
/**
 * Source des positions et des courses : le GTFS-RT du SAE tiré de la même table que le SIRI-Lite
 * ({@link VEHICLE_MONITORING_URL}), une entité par course et non par véhicule (~25 Ko, cf.
 * `currentVehicleRecords`).
 *
 * Pas `vehicle-tc-tr/download`, qui en est un dérivé corrompu : quand le SAE prête la même course à
 * deux véhicules — un bus en retard rattrapé par celui de derrière, deux lignes sur un tronc commun —,
 * il en publie l'identifiant de l'un avec la position et le quai de l'autre. Mesuré le 2026-11-30 :
 * 148 relevés sur 737 s'écartaient de la position que le SIRI-Lite donne au même véhicule à la même
 * seconde, jusqu'à 475 m ; aucun sur 4 205 pour celui-ci. Il est en outre rafraîchi toutes les dix
 * secondes, là où l'autre ne bouge que deux fois par minute.
 */
export const VEHICLE_POSITIONS_URL =
	"https://api.mrn.cityway.fr/dataflow/realtime/vehicle-monitoring?provider=TCAR&dataFormat=GTFS-RT";
/** Rafraîchissement des positions, relevés TCAR comme réseaux relayés. */
export const VEHICLE_POSITIONS_INTERVAL = Temporal.Duration.from({ seconds: 10 }).total("milliseconds");
/**
 * La même donnée SAE, en JSON non compressé (280 à 420 Ko en journée, mesuré le 2026-12-12) mais
 * complète : elle seule porte la girouette du véhicule. On s'en sert pour vérifier la ligne du flux
 * source, en confrontant cette girouette aux destinations déclarées de la ligne
 * ({@link LINE_DESTINATIONS}), et pour juger la course sur la destination ({@link DESTINATION_STOPS},
 * {@link PULL_OUT_DESTINATIONS}).
 *
 * Rechargé chaque minute, et non plus toutes les cinq : le SAE y alterne ses lots comme dans le
 * GTFS-RT, et un véhicule ne figure que dans un relevé sur deux environ. Le 2026-12-12, la 848, sortie
 * vers Europe et visible 8 min, n'a jamais eu de girouette en production : aucun des deux instantanés
 * chargés ne la portait, et sa mise en ligne ne pouvait être reconnue.
 */
export const VEHICLE_MONITORING_URL =
	"https://api.mrn.cityway.fr/dataflow/realtime/vehicle-monitoring?provider=TCAR&dataFormat=SIRI-LITE";
export const VEHICLE_MONITORING_INTERVAL = Temporal.Duration.from({ minutes: 1 }).total("milliseconds");
/**
 * Les trip updates du SAE. `realtime/stop-monitoring` en est la source, 20 s plus fraîche en médiane
 * (mesuré le 2026-11-30), mais sans compression : ~180 Ko par relevé contre ~110 Ko ici, soit
 * ~290 Mo de plus par jour. Ses rangs d'arrêt sont aussi ceux du SAE, son `delay` compté sur sa grille,
 * et son `Last-Modified` ne suit pas son contenu. Celui-ci a les rangs du GTFS publié, et pas de `delay`.
 */
export const TRIP_UPDATES_URL =
	"https://api.mrn.cityway.fr/dataflow/horaire-tc-tr/download?provider=TCAR&dataFormat=GTFS-RT";
/** Rafraîchissement des trip updates, TCAR comme réseaux relayés. */
export const TRIP_UPDATES_INTERVAL = Temporal.Duration.from({ seconds: 20 }).total("milliseconds");
/**
 * Délai au-delà duquel on renonce au relevé d'un flux source, réponse comprise. Un relevé de trip
 * updates attend la fin du précédent (cf. `refreshTripUpdates`) : sans borne, une seule requête restée
 * pendante figerait tout le flux — trip updates et courses non honorées — jusqu'au redémarrage. Moins
 * que {@link TRIP_UPDATES_INTERVAL}, pour qu'un relevé en échec n'en retarde aucun autre.
 */
export const FEED_FETCH_TIMEOUT = Temporal.Duration.from({ seconds: 15 }).total("milliseconds");
/**
 * L'ancien GTFS-RT du réseau. Il tranche la ligne et le sens du véhicule, mais il fournit aussi et
 * surtout la position qu'on publie : celle du flux SAE part parfois à l'autre bout du monde, quand
 * celle-ci reste juste (cf. {@link PREFERRED_POSITION_STALENESS}).
 */
export const VERIFICATION_FEED_URL = "https://reseau-astuce.fr/ftp/gtfsrt/Astuce.VehiclePosition.pb";
/**
 * Les trip updates de l'ancien GTFS-RT. Ils prennent le relais du flux SAE pour les courses dont il
 * ne parle pas, ou plus depuis {@link LEGACY_TAKEOVER_DELAY} — toutes, lorsqu'il est en panne (cf.
 * `legacyTripUpdate`). Relevés au rythme de {@link TRIP_UPDATES_INTERVAL}.
 */
export const LEGACY_TRIP_UPDATES_URL = "https://reseau-astuce.fr/ftp/gtfsrt/Astuce.TripUpdate.pb";
/**
 * Délai sans mise à jour du flux SAE au-delà duquel l'ancien GTFS-RT reprend une course que le SAE
 * publiait. En deçà, le SAE garde la main : les deux flux ne se relaient pas d'un relevé à l'autre au
 * gré d'un trou passager.
 */
export const LEGACY_TAKEOVER_DELAY = Temporal.Duration.from({ minutes: 3 }).total("seconds");
/**
 * Nombre d'arrêts en amont du premier que l'ancien GTFS-RT annonce, sur lesquels on reporte toujours
 * son retard ou son avance — en plus de ceux dont l'heure théorique n'est pas venue. Il passe à
 * l'arrêt suivant dès que le véhicule arrive au sien : celui où le véhicule se trouve encore, portes
 * ouvertes, n'a alors plus d'horaire (cf. `backfillStops`).
 */
export const LEGACY_BACKFILLED_STOPS = 2;
/**
 * Durée pendant laquelle on retient le dernier horaire qu'une source a annoncé pour les arrêts d'une
 * course, au-delà de sa fin — théorique ou annoncée, la plus tardive des deux (cf.
 * `useStopTimeMemory`). Les arrêts desservis se publient ainsi avec leur horaire de passage tant que
 * la course circule, et un peu au-delà, le temps qu'une source en retard la termine.
 */
export const STOP_TIME_RETENTION = Temporal.Duration.from({ minutes: 30 }).total("seconds");
/**
 * Rafraîchissement du flux de vérification. Il republie ses relevés à la minute, mais il est devenu
 * la source des positions publiées : l'interroger moins souvent que le flux SAE ferait traîner tout
 * le feed d'autant. D'où le même rythme que {@link VEHICLE_POSITIONS_INTERVAL} — c'est un fichier statique léger.
 */
export const VERIFICATION_FEED_INTERVAL = VEHICLE_POSITIONS_INTERVAL;
/**
 * Le GTFS dont le flux de vérification tire ses identifiants de course. Ce n'est pas celui que le feed
 * publie : un même `trip_id` peut y désigner une autre course, d'où un rapprochement avant d'injecter
 * un véhicule que seul ce flux voit (cf. `matchLegacyTrip`). Retéléchargé, comme le GTFS publié, au
 * seul changement de son Last-Modified (cf. {@link GTFS_CHECK_INTERVAL}).
 */
export const LEGACY_GTFS_URL = "https://exs.tcar.cityway.fr/gtfs.aspx?key=TCAR&operatorCode=ASTUCE";
/**
 * Écart maximal, en kilomètres, entre les terminus de deux courses pour les tenir pour les mêmes d'un
 * GTFS à l'autre. Les quais n'y portent pas les mêmes identifiants, seules leurs coordonnées se
 * comparent — et elles ne coïncident pas au mètre près.
 */
export const LEGACY_TERMINUS_TOLERANCE = 0.1;
/**
 * Âge au-delà duquel la position du flux Astuce cesse d'être préférée à celle du flux SAE.
 *
 * Le SAE sort par moments des coordonnées aberrantes, et rien en aval ne les rattrape : l'écart à la
 * shape ne protège que le prochain arrêt calculé, jamais la position publiée. Le flux Astuce, lui,
 * reste juste. On le préfère donc systématiquement — non pas quand le SAE paraît se tromper, ce qui
 * demanderait de savoir le dire, mais dès qu'Astuce a quelque chose d'assez frais à proposer.
 *
 * Bien plus court que {@link VERIFICATION_STALENESS} : une position de quinze minutes vérifie encore
 * une ligne, elle ne situe plus un véhicule.
 */
export const PREFERRED_POSITION_STALENESS = Temporal.Duration.from({ minutes: 2 }).total("seconds");
/**
 * Âge au-delà duquel la course qu'Astuce donne au véhicule cesse de primer sur celle du SAE (cf.
 * `vehicleRecords`). Plus large que {@link PREFERRED_POSITION_STALENESS} : Astuce ne réhorodate pas
 * toujours un véhicule à quai, et sa course y reste juste quand sa position ne situe plus rien. À
 * 2 min, la source de la course changeait deux fois plus souvent qu'à 5 (mesuré le 2026-12-09).
 */
export const LEGACY_TRIP_STALENESS = Temporal.Duration.from({ minutes: 5 }).total("seconds");
/**
 * Le parc des trois réseaux — TCAR, TAE, TNI —, véhicule par véhicule : c'est lui qui dit si un
 * véhicule est accessible en fauteuil roulant, et quelle est son immatriculation. Il ne bouge qu'au gré
 * des mises en service, d'où un rafraîchissement horaire.
 */
export const VEHICLES_URL = "https://999.tcrn.fr/vehicles.json";
export const VEHICLES_INTERVAL = Temporal.Duration.from({ hours: 1 }).total("milliseconds");
/**
 * Les lignes du réseau Astuce telles que Bus Tracker les présente — TCAR, TAE et TNI confondus —, dont
 * le pictogramme que l'interface de gestion affiche. Il ne change qu'aux refontes, d'où un
 * rafraîchissement espacé.
 */
export const LINE_CARTRIDGES_URL = "https://bus-tracker.fr/api/networks/1?withDetails=true";
export const LINE_CARTRIDGES_INTERVAL = Temporal.Duration.from({ hours: 12 }).total("milliseconds");
/**
 * Lignes du TEOR. Un véhicule qui y circule est jugé sur son accessibilité aux quais TEOR
 * (`teor_accessible`) plutôt que sur son accessibilité générale, qui ne sert alors que de repli.
 */
export const TEOR_ROUTES = new Set(["TCAR:91", "TCAR:92", "TCAR:93", "TCAR:94"]);
export const VEHICLE_OCCUPANCY_STALENESS = Temporal.Duration.from({ minutes: 3 }).total("milliseconds");
export const VEHICLE_OCCUPANCY_STATUS_URL = atob("aHR0cHM6Ly90Y2FyLmZsb3dseS5yZS9Qb3J0YWwvTWFwRGV2aWNlcy5hc3B4");

/**
 * Âge au-delà duquel une position n'est plus diffusée. Il joue à deux endroits :
 *
 *  - sur la date brute de la source, pour écarter un relevé d'emblée. Qu'elle cesse elle-même de
 *    réhorodater un véhicule est un aveu : elle l'a bel et bien perdu ;
 *  - sur la date du dernier mouvement, pour sortir du feed un véhicule à l'arrêt — ce qu'elle
 *    réhorodate n'est pas fiable pour autant (cf. `useMovementTracker`).
 */
export const VEHICLE_STALENESS = Temporal.Duration.from({ minutes: 10 }).total("seconds");

/**
 * Durée d'immobilité au-delà de laquelle un véhicule cesse d'être mis à jour, quoi qu'en dise la
 * source. Celle-ci réhorodate « maintenant » des véhicules déconnectés depuis des heures : seul le
 * mouvement constaté prouve qu'elle les a encore au bout du fil (cf. `useMovementTracker`).
 *
 * Le véhicule a déjà quitté le feed bien avant, passé {@link VEHICLE_STALENESS} d'immobilité. Ce
 * délai-ci gouverne l'entretien de ce qui ne s'y voit plus : entre les deux, la course, le quai et
 * le rang continuent de suivre la source, de sorte que le véhicule reparte juste au premier
 * mouvement. Au-delà, plus rien n'est touché.
 *
 * Sauf pour un véhicule qui attend son départ : celui-là reste suivi et publié aussi longtemps qu'il
 * patiente (cf. {@link DEPARTURE_GRACE}).
 */
export const IMMOBILITY_LIMIT = Temporal.Duration.from({ minutes: 30 }).total("seconds");

/**
 * Délai accordé à une course après son heure de départ avant de tenir son véhicule pour mort.
 *
 * Un véhicule qui attend son départ à son terminus ne bouge pas, et les durées ci-dessus le
 * sortiraient du feed au bout de dix minutes puis cesseraient de le suivre au bout de trente : il
 * faudrait alors qu'il démarre pour y revenir, quand c'est justement en tête de course qu'il
 * intéresse le voyageur. Aucune d'elles ne joue donc contre lui tant que sa course n'a pas dépassé
 * son départ de ce délai — ni {@link VEHICLE_STALENESS}, ni {@link IMMOBILITY_LIMIT}, ni
 * {@link VEHICLE_MEMORY_DURATION}. Un véhicule mis à quai une heure et demie avant son service reste ainsi
 * publié une heure et demie durant (cf. `awaitsDeparture`).
 *
 * Ce délai-ci ne mesure donc pas une attente, bornée ailleurs (cf. {@link SERVICE_RUN_MARGIN}), mais
 * le retard au départ au-delà duquel un véhicule qui n'a toujours pas bougé n'attend visiblement plus
 * rien.
 *
 * Le départ retenu est celui du flux temps réel quand il l'annonce — le retard pris avant même de
 * partir s'y lit — et à défaut celui du GTFS statique.
 */
export const DEPARTURE_GRACE = Temporal.Duration.from({ minutes: 10 }).total("seconds");

/**
 * Marge autour du créneau théorique d'une course — de son départ à son arrivée — au-delà de laquelle
 * l'instant de référence ne la rattache à aucune journée de service (cf. `resolveServiceRun`).
 *
 * Sans elle, la journée retenue était toujours la plus proche, si loin soit-elle. Or la source
 * continue d'annoncer un véhicule garé sur sa course du matin : le soir venu, le départ de demain
 * devenait plus proche que l'arrivée d'aujourd'hui, et le véhicule passait pour attendre son service
 * du lendemain — republié, daté de demain. Deux heures couvrent l'attente au terminus comme le retard.
 */
export const SERVICE_RUN_MARGIN = Temporal.Duration.from({ hours: 2 }).total("seconds");

/**
 * Durée pendant laquelle un véhicule reste mémorisé après son dernier mouvement. Il n'est plus émis
 * passé {@link VEHICLE_STALENESS}, mais la course qu'on lui connaissait l'attend : un véhicule qui
 * repart sans être vérifiable retrouve ainsi sa course au lieu de repartir de rien.
 *
 * Seul le publié périme ainsi ; l'empreinte de position qui date les mouvements, elle, ne périme
 * jamais (cf. `useMovementTracker`).
 */
export const VEHICLE_MEMORY_DURATION = Temporal.Duration.from({ minutes: 90 }).total("seconds");

/**
 * Durée pendant laquelle la source doit annoncer un véhicule sans interruption sur une autre voiture
 * (`block_id`) que celle de sa course, avant qu'on l'y croie (cf. `poll`). Un bus reste normalement
 * sur sa voiture, et quand le SAE lui prête la course d'une autre, c'est presque toujours une erreur
 * fugace : mesuré le 2026-11-30, des 303 écarts au terme desquels le véhicule revenait sur sa voiture,
 * 293 avaient duré moins de cinq minutes. Un vrai changement de voiture, plus rare, ne se publie
 * qu'avec ce délai.
 */
export const BLOCK_CHANGE_CONFIRMATION = Temporal.Duration.from({ minutes: 5 }).total("seconds");

/**
 * Temps pendant lequel une voiture reste tenue par le dernier véhicule qu'on y a publié : passé ce délai
 * sans personne, elle ne roule pas, et un changement de voiture vers elle n'est pas une permutation (cf.
 * `poll`).
 *
 * Une permutation a besoin d'une contrepartie. La régulation échange deux bus, ou un bus en relève un
 * autre : la voiture qu'un bus quitte est reprise, et celle qu'il prend avait un bus. Le SAE, lui, donne
 * volontiers à un bus en retard le départ voisin d'une voiture qui ne roule pas ce jour-là, au même
 * terminus, trois à cinq minutes après le sien. Il l'y laisse 5 à 15 minutes, puis le remet sur sa
 * voiture. Le 9113 et le 9116 du T4, toutes leurs courses en rouge, ont pris ainsi le 5303, le 6209,
 * le 6411, le 6517 et le 6518, à quai à Mont aux Malades ou au CHU. Mesuré sur la timeline du 2026-12-04
 * au 2026-12-07 : ces écarts vers une voiture vide, alors que personne ne reprenait celle du bus,
 * étaient au nombre de 10, et le bus est revenu sur sa voiture dans les 10 cas. Avec 90 minutes, aucun
 * des 42 vrais changements de voiture (relèves, permutations, voitures qui démarrent) n'était concerné.
 */
export const VOITURE_CREW_MEMORY = Temporal.Duration.from({ minutes: 90 }).total("seconds");

/**
 * Durée pendant laquelle la source doit tenir, une fois le véhicule parti du terminus, le changement de
 * voiture qu'elle lui annonçait à quai, avant qu'on l'y croie (cf. {@link ORIGIN_RADIUS}). Le SAE ne
 * remet le véhicule sur sa voiture qu'un moment après le départ : mesuré le 2026-12-05 de 17:37 à 19:07,
 * les rames qu'il donnait à quai B de Boulingrin au départ suivant du quai C, celui d'une autre voiture,
 * en sortaient encore avec, et n'en étaient remises sur la leur que 40 à 60 s plus tard (7 rames sur 7,
 * chacune arrivée en retard) ; le 722 de la 03, 30 s après. Les croire au départ les publiait cinq à six
 * minutes sur la course d'un autre véhicule (cf. {@link BLOCK_CHANGE_CONFIRMATION}), soit 47 min en
 * 1 h 30. Une vraie permutation, elle, tient : elle ne passe qu'avec ce délai.
 */
export const DEPARTURE_CONFIRMATION = Temporal.Duration.from({ minutes: 2 }).total("seconds");

/**
 * Avance au-delà de laquelle la course d'une autre voiture, annoncée à un véhicule loin de son terminus
 * de départ, n'est pas même comptée comme changement de voiture (cf. {@link BLOCK_CHANGE_CONFIRMATION}) :
 * il roule, elle ne part que plus tard à l'horaire. Le 2026-12-10, la rame 852, relevée à 21:29 sur la
 * 21:35 de sa voiture (9006) à Boulingrin, s'est vu annoncer la 22:26 de la 9021, tenue par la 832 qui
 * la roulait encore en sens inverse ; l'annonce a tenu 15 min, la 852 a été publiée en route sur une
 * course partant 47 min plus tard, et la 21:35 constatée orpheline.
 *
 * L'horaire théorique compte, et non le départ annoncé : un SAE qui croit le véhicule sur la course en
 * avance d'autant son départ prévu. Un bus qui part un peu en avance sur la course d'une autre voiture
 * reste en deçà.
 */
export const PREMATURE_CLAIM_LEAD = Temporal.Duration.from({ minutes: 5 }).total("seconds");

/**
 * Durée pendant laquelle un réseau relayé doit annoncer un véhicule sans interruption sur une autre
 * voiture (`block_id`) que la sienne, avant qu'on l'y croie (cf. `useRelayedBlockLocks`).
 */
export const RELAYED_BLOCK_CHANGE_CONFIRMATION = Temporal.Duration.from({ minutes: 10 }).total("seconds");

/**
 * Temps sans course — hors du flux, ou sans course annoncée — au-delà duquel un véhicule relayé perd
 * son verrou de voiture : la voiture qu'on lui annonce ensuite passe d'emblée (cf.
 * `useRelayedBlockLocks`).
 */
export const RELAYED_BLOCK_LOCK_MEMORY = Temporal.Duration.from({ minutes: 15 }).total("seconds");

/**
 * Rayon du premier arrêt de la course annoncée, en kilomètres, qui dit si un véhicule est à son
 * terminus de départ. Un changement de voiture que la source annonce au véhicule tant qu'il y est, et
 * qu'elle lui maintient sans interruption jusqu'à ce qu'il en sorte, se croit peu après sa sortie
 * (cf. {@link DEPARTURE_CONFIRMATION}), sans attendre {@link BLOCK_CHANGE_CONFIRMATION}. L'annonce faite
 * à quai ne suffit pas : le SAE peut encore se raviser tant que le bus patiente, seul le départ physique
 * tranche — et encore, le SAE ne se reprend parfois qu'une fois le véhicule parti.
 *
 * Au terminus de départ, c'est la régulation qui parle : deux bus s'y retrouvent, l'un en retard, et
 * celui qui est prêt part sur le départ le plus ancien. Le SAE l'annonce juste, au départ même — le
 * 2026-11-30 à Mont aux Malades, le 6523 (9104) est parti sur la course de 19:03 de la 9109, le 5308
 * (9109) en retard sur celle de 19:15 de la 9104 ; la 9109 finissait là, et c'est le 6523 qui est
 * rentré au dépôt. Attendre la confirmation les publiait croisés treize minutes durant.
 *
 * En route, entre deux bus collés, le SAE se trompe au contraire, et la confirmation reste de mise.
 */
export const ORIGIN_RADIUS = 0.1;

/**
 * Rayon autour du premier arrêt d'une course, en kilomètres, dans lequel un véhicule passe pour
 * l'attendre à son terminus quand le SAE lui prête une position figée sur cette course (cf.
 * `strayedFromOrigin`). Plus large que {@link ORIGIN_RADIUS} : le dernier relevé de la course qui
 * arrive est pris au quai d'arrivée, qui n'est pas toujours celui du départ — au CHU Charles Nicolle,
 * le T1 arrive à 90 m du quai d'où il repart. C'est aussi la marge au-delà du deuxième arrêt passé
 * laquelle la position contredit le rang de départ.
 */
export const UNDEPARTED_RADIUS = 0.3;

/**
 * Temps après son arrivée au-delà duquel une course est derrière le véhicule qui l'a assurée (cf.
 * `runIsOver`). L'arrivée est la plus tardive de la théorique et de celle qu'annoncent les trip updates :
 * une course en retard n'est pas finie à l'heure.
 *
 * Passé ce délai, la course n'est plus publiée, même si la source l'annonce encore — le SAE garde un
 * véhicule sur la course qu'il a finie jusqu'à {@link SERVICE_RUN_MARGIN} après, et le feed le montrait
 * jusqu'à une heure de trop. Le véhicule sort alors sans course. Et elle ne le lie plus à sa voiture
 * (cf. {@link BLOCK_CHANGE_CONFIRMATION}) : un bus qui reprend du service après sa pause, encore au
 * registre (cf. {@link VEHICLE_MEMORY_DURATION}), part sans attendre sur une autre.
 */
export const RUN_OVER_MARGIN = Temporal.Duration.from({ minutes: 15 }).total("seconds");

/**
 * Temps de route loin du tracé de sa course (cf. {@link MAX_SHAPE_OFFSET}) au-delà duquel un véhicule
 * la perd, quand la source ne la lui confirme pas. Le SAE laisse parfois un bus sur une course du matin,
 * non suivie, pendant qu'il roule ailleurs ; il l'accroche au passage à un départ de la ligne, et on
 * gardait ce départ des heures durant, à ne faire que rafraîchir sa position (6521, le 2026-11-30).
 * Une course que la source confirme n'est jamais retirée ainsi : son véhicule est dévié.
 */
export const OFF_ROUTE_LIMIT = Temporal.Duration.from({ minutes: 10 }).total("seconds");

/**
 * Terminus où le SAE perd les véhicules à quai, et où l'on assure soi-même la relève : arrivé au bout
 * d'une course, le véhicule que la source ne voit plus passe sur la course suivante de sa voiture, qui
 * part du même terminus (cf. `handOverAtTerminus`).
 *
 * Le métro à Boulingrin : mesuré le 2026-12-02, une rame à quai A, C ou D cesse d'être réhorodatée dès
 * qu'elle y entre — parfois dès Beauvoisine —, le SAE republiant tel quel son dernier relevé, sur la
 * course qu'elle vient d'achever. Elle n'y réapparaît, sur la course suivante de sa voiture, qu'une fois
 * repartie : le 841 arrivé à 8 h 47 (quai A), muet jusqu'à 8 h 56 et retrouvé à Beauvoisine. Au quai B,
 * le SAE la suit et la bascule lui-même. Le GTFS fait toujours repartir une rame du quai où elle est
 * arrivée, 4 à 12 minutes plus tard.
 *
 *  - `routeId` : identifiant GTFS de la ligne ;
 *  - `stopIds` : quais du terminus, tels que le GTFS les dessert. La course achevée doit y finir, la
 *    suivante en partir.
 */
export const HANDOVER_TERMINI: { routeId: string; stopIds: string[] }[] = [
	{ routeId: "TCAR:90", stopIds: ["TCAR:ABOU", "TCAR:BBOU", "TCAR:CBOU", "TCAR:DBOU"] },
];

/**
 * Silence de la source au-delà duquel un véhicule au bout de sa course, à l'un des terminus de
 * {@link HANDOVER_TERMINI}, passe pour perdu à quai : on le bascule alors sur la course suivante de sa
 * voiture. Le SAE réhorodate un véhicule qu'il voit toutes les 25 à 40 secondes.
 */
export const HANDOVER_SILENCE = Temporal.Duration.from({ seconds: 90 }).total("seconds");

/**
 * Battement maximal entre l'arrivée d'une course à l'un des terminus de {@link HANDOVER_TERMINI} et le
 * départ de la suivante de sa voiture pour qu'on y bascule le véhicule perdu : au-delà, la voiture
 * marque une pause, ou rentre, et rien ne dit où le véhicule l'attend. Le métro en compte 4 à 12 minutes.
 *
 * Vaut aussi pour la relève au terminus de substitution d'une course déviée (cf. `detourTerminusRelay`).
 */
export const HANDOVER_MAX_LAYOVER = Temporal.Duration.from({ minutes: 20 }).total("seconds");

/**
 * Âge au-delà duquel un relevé de vérification — flux Astuce comme instantané SAE — ne confirme plus
 * rien. Une source muette et une source périmée reviennent au même : elles ne valident pas.
 */
export const VERIFICATION_STALENESS = Temporal.Duration.from({ minutes: 15 }).total("seconds");

/**
 * Écart latéral maximal, en kilomètres, entre la position d'un véhicule et la shape de sa course.
 * Au-delà, la position ne le situe plus sur son itinéraire — déviation, relevé GPS aberrant, shape
 * qui ne lui correspond pas — et le prochain arrêt qu'on en déduirait ne voudrait rien dire. On
 * garde alors le dernier qu'on savait juste (cf. `useVehicleLocator`).
 */
export const MAX_SHAPE_OFFSET = 0.15;

/**
 * Rayon du « à quai », en kilomètres. Il joue des deux côtés du point d'arrêt : en deçà le véhicule
 * y arrive, au-delà il n'en est pas encore reparti. La dérive GPS le pousse volontiers quelques
 * mètres trop loin, et sans cette marge il annoncerait l'arrêt suivant portes encore ouvertes.
 */
export const STOPPED_AT_RADIUS = 0.03;

/** Distance restante, en kilomètres, en deçà de laquelle le véhicule est annoncé en approche. */
export const INCOMING_AT_RADIUS = 0.1;

/**
 * Vitesse plafond retenue pour borner l'avance plausible d'un véhicule entre deux relevés, en
 * kilomètres par seconde (90 km/h). Elle restreint la projection sur la shape autour de la dernière
 * abscisse connue : une shape qui repasse au même endroit — boucle, tronçon emprunté dans les deux
 * sens — offre sinon plusieurs projetés également plausibles.
 */
export const MAX_VEHICLE_SPEED = 0.025;

/**
 * Recul toléré sur la shape d'un relevé à l'autre, en kilomètres. Un véhicule n'avance pas toujours :
 * le bruit GPS le fait osciller, et il manœuvre pour de bon aux terminus.
 */
export const PROJECTION_BACKTRACK = 0.2;

/**
 * Portée minimale de la fenêtre de projection, en kilomètres. Elle absorbe les longues absences — un
 * véhicule perdu puis retrouvé plus loin — sans pour autant rouvrir la shape entière.
 */
export const MIN_PROJECTION_REACH = 2;

/**
 * Girouettes qui signalent un retour au dépôt : un véhicule qui les affiche est haut-le-pied, il
 * roule mais n'assure plus rien. Sa position est publiée avec cette destination-là, mais jamais la
 * course que le SAE continue de lui prêter.
 *
 * Rapprochées comme les destinations de {@link LINE_DESTINATIONS} : casse, accents et ponctuation
 * n'ont pas d'importance, le reste doit correspondre.
 */
export const DEPOT_DESTINATIONS = ["Dépôt 2 Rivières", "Dépôt St-Julien"];

/**
 * Destinations affichées par les véhicules, ligne par ligne, écrites **comme le SAE les écrit** —
 * abréviations comprises (« CHU Ch. Nicolle », « V. Schoelcher », « Boulingrin C ») : la comparaison
 * se fait sur ces chaînes-là, pas sur les libellés du GTFS.
 *
 * La table ne sert qu'aux véhicules que le flux de vérification ignore — il tranche seul dès qu'il en
 * connaît un (cf. `verifyVehicle`). Deux cas, donc :
 *
 *  1. girouette déclarée pour la ligne → le véhicule passe ;
 *  2. girouette étrangère à la ligne, ou ligne absente de la table → le véhicule est écarté.
 *
 * Une ligne déclarée doit donc porter **toutes** ses destinations, pas seulement celles qui posent
 * question, faute de quoi ses véhicules légitimes tombent dans le second cas.
 *
 * Une destination que plusieurs lignes partagent (« Mont aux Malades », T1 et T5) se déclare sur
 * chacune : elle ne les départage pas, c'est le verrou de ligne qui s'en charge (cf. `useLineLocks`).
 *
 * ⚠ Table de départ récoltée sur un échantillon de sept minutes un samedi matin : elle est
 * incomplète. Le journal signale chaque girouette non déclarée avec la ligne et le terminus attendu —
 * de quoi la compléter au fil de l'eau.
 */
export const LINE_DESTINATIONS = new Map<string, string[]>([
	["01", ["Stade Diochon", "Pl. de la Ronce"]],
	["02", ["La Vatine-C.Cial", "Hôtel de Ville", "Tamarelle"]],
	["03", ["Pôle Multimodal", "C. Commercial", "HDV Sotteville"]],
	["04", ["Hameau Frévaux", "Mont-Riboudet"]],
	["05", ["Lycée Galilée", "Théâtre des Arts"]],
	["07", ["La Pléiade", "HDV Sotteville"]],
	["08", ["Lycée du Cailly", "Tamarelle"]],
	["10", ["Portes de l'Ouest", "Lycée Flaubert", "La Maine", "Maromme La Maine"]],
	["11", ["Ile Lacroix", "Coll. L.de Vinci"]],
	["15", ["Collège J. Verne", "Grand Val", "Hôtel de Ville"]],
	["20", ["Le Chapître", "Mairie St Aubin", "Rue de l'Eglise", "Hôtel de Ville"]],
	["22", ["Barr.de Darnétal", "P. de la Vatine"]],
	["41", ["Ancienne Mare", "La Bastille"]],
	["43", ["Longs Vallons", "Place du Vivier"]],
	[
		"90",
		[
			"Boulingrin A",
			"Boulingrin B",
			"Boulingrin C",
			"Boulingrin D",
			"Théâtre des Arts",
			"Joffre-Mutualité",
			"Avenue de Caen",
			"Place du 8-Mai",
			"Saint-Julien",
			"J.F. Kennedy",
			"Georges Braque",
			"Europe",
			"Honoré de Balzac",
			"HDV Sotteville",
			"Toit Familial",
			"Ernest Renan",
			"Technopôle",
		],
	],
	["91", ["CHU Ch. Nicolle", "Mont aux Malades"]],
	["92", ["V. Schoelcher", "Tamarelle"]],
	["93", ["Durécu-Lavoisier", "Monet"]],
	["94", ["ESIGELEC", "Marie Curie-MTC"]],
	["95", ["Champlain", "Mont aux Malades"]],
	["98", ["Hôtel de Ville", "La Pléiade", "Cateliers"]],
]);

/**
 * Quais qu'impose la destination du SAE, là où elle départage des courses de même ligne et de même
 * sens. Le métro, au départ de Boulingrin, file vers Georges Braque (par Avenue de Caen) ou vers
 * Technopôle (par Europe) ; vers Boulingrin, la destination porte le quai d'arrivée — « Boulingrin C » —,
 * celui que le GTFS donne à la course (`stop_times.txt`).
 *
 * Le SAE prête volontiers à une rame la course d'une autre voiture, et la course d'une branche à la
 * rame qui part sur l'autre : 2026-12-12, la 843, partie vers Technopôle et affichée comme telle, a
 * reçu la 2848 vers Georges Braque, publiée dix minutes. La destination du SAE fait foi : une course qui
 * ne dessert pas le quai qu'elle impose est écartée, et le véhicule recalé sur une course qui le
 * dessert — une autre que la source lui prête, sinon celle dont l'horaire colle à sa position (cf.
 * `recalibrateOnDestination`).
 *
 *  - `routeId`, `directionId` : la ligne et le sens visés, au format du GTFS ;
 *  - `stops` : pour chaque quai (`stop_id` du GTFS) que toute course concernée dessert, les
 *    destinations du SAE qui l'imposent, écrites comme dans {@link LINE_DESTINATIONS}.
 *
 * Une destination absente de la table pour la ligne et le sens de la course (tronc commun, girouette
 * de la course précédente encore affichée au terminus) ne dit rien : aucune course n'est jugée sur elle.
 */
export const DESTINATION_STOPS: {
	routeId: string;
	directionId: number;
	stops: { stopId: string; destinations: string[] }[];
}[] = [
	{
		routeId: "TCAR:90",
		directionId: 0,
		stops: [
			{
				stopId: "TCAR:AVCAE0",
				destinations: ["Avenue de Caen", "Place du 8-Mai", "Saint-Julien", "J.F. Kennedy", "Georges Braque"],
			},
			{
				stopId: "TCAR:EUROP0",
				destinations: ["Europe", "Honoré de Balzac", "HDV Sotteville", "Toit Familial", "Ernest Renan", "Technopôle"],
			},
		],
	},
	{
		routeId: "TCAR:90",
		directionId: 1,
		stops: [
			{ stopId: "TCAR:ABOU", destinations: ["Boulingrin A"] },
			{ stopId: "TCAR:BBOU", destinations: ["Boulingrin B"] },
			{ stopId: "TCAR:CBOU", destinations: ["Boulingrin C"] },
			{ stopId: "TCAR:DBOU", destinations: ["Boulingrin D"] },
		],
	},
];
/**
 * Écart toléré entre l'horaire théorique d'une course, à l'endroit où l'on situe le véhicule, et
 * l'instant présent, pour l'y recaler d'après sa destination (cf. {@link DESTINATION_STOPS}) : jusqu'à
 * `late` de retard, `early` d'avance. À quai au premier arrêt, le véhicule attend son départ : l'avance
 * y va jusqu'à {@link HANDOVER_MAX_LAYOVER}.
 */
export const DESTINATION_RECALIBRATION = {
	late: Temporal.Duration.from({ minutes: 15 }).total("seconds"),
	early: Temporal.Duration.from({ minutes: 3 }).total("seconds"),
};

/**
 * Girouettes de mise en ligne : la destination qu'affiche un véhicule en route vers le premier arrêt
 * d'une course qui ne part pas d'un terminus de dépôt, et ce premier arrêt. Le SAE ne rattache jamais
 * le véhicule à cette course : il lui prête celle, dans l'autre sens, dont il parcourt le tracé en
 * sortant du dépôt.
 *
 * Le métro qui sort de Saint-Julien pour un départ d'Europe vers Technopôle (capture du 2026-12-12,
 * 3238 de 12:31 et 3237 de 12:45) : il remonte la branche Georges Braque, où le SAE lui donne la course
 * vers Boulingrin d'une autre voiture qui passe — la 848 la 3411 de la 9001, la 839 la 3218 de la
 * 9010 —, en sens A et girouette « Europe ». Passé Avenue de Caen, il bifurque vers Europe : le SAE le
 * perd (la 848, 26 min durant), ou le garde sous cette course figée à Avenue de Caen, position à jour
 * (la 839, à l'heure tout du long). Il ne le retrouve qu'à Technopôle, sur la course suivante de sa
 * voiture. Le départ d'Europe ne recevait jamais de véhicule, et partait non honoré avec les deux
 * suivantes de sa voiture.
 *
 * Une course que la source lui prête dans l'autre sens que la course de mise en ligne est démentie (cf.
 * `contradictsDestination`), et le véhicule rattaché au prochain départ de `originStopId` que personne ne
 * tient (cf. {@link PULL_OUT_ATTACHMENT}). Une course du même sens n'est jugée que sur
 * {@link DESTINATION_STOPS} : la girouette n'y départage que la branche.
 *
 *  - `routeId`, `directionId` : la ligne et le sens des courses de mise en ligne, au format du GTFS ;
 *  - `destination` : la girouette, écrite comme dans {@link LINE_DESTINATIONS} ;
 *  - `originStopId` : le premier arrêt de ces courses (`stop_id` du GTFS).
 */
export const PULL_OUT_DESTINATIONS: {
	routeId: string;
	directionId: number;
	destination: string;
	originStopId: string;
}[] = [{ routeId: "TCAR:90", directionId: 0, destination: "Europe", originStopId: "TCAR:EUROP0" }];
/**
 * Fenêtre où chercher la course de mise en ligne d'un véhicule qui affiche sa girouette (cf.
 * {@link PULL_OUT_DESTINATIONS}) : un départ d'ici `lead`, ou passé depuis moins de `late`. Le
 * 2026-12-12, le métro apparaissait à Saint-Julien 10 à 12 minutes avant le départ d'Europe, jusqu'à
 * 2 minutes après pour un départ tardif.
 *
 * `late` reste court : le métro de 12:45, apparu à 12:35, aurait sinon pris le départ de 12:31 au métro
 * qui le faisait, perdu du SAE. Rattaché, le véhicule garde sa course jusqu'à son arrivée, même perdu de
 * la source (cf. `holdUntil`) : un départ manqué l'est par une rame qui n'est jamais sortie.
 */
export const PULL_OUT_ATTACHMENT = {
	lead: Temporal.Duration.from({ minutes: 20 }).total("seconds"),
	late: Temporal.Duration.from({ minutes: 3 }).total("seconds"),
};

/**
 * Un quai qu'une info trafic annonce supprimé mais que les courses desservent bel et bien : la
 * desserte nominale est supprimée, mais un arrêt provisoire a été graphiqué dans le GTFS, et il n'y a
 * donc rien à annoncer supprimé.
 *
 * L'exception ne vaut que pour l'info trafic citée : si une AUTRE alerte supprime le même quai, il
 * repasse en supprimé.
 *
 *  - `alertId` : numéro de l'info trafic, tel qu'il termine l'identifiant d'entité du flux d'alertes
 *    (« 00000000-0000-0000-0000-000000022467 » → « 22467 ») ;
 *  - `routeId` : identifiant GTFS de la ligne — le libellé commercial n'y figure pas (la F7 est
 *    `TCAR:07`) ;
 *  - `stopIds` : identifiants GTFS des QUAIS, pas du nom d'arrêt : un arrêt en porte plusieurs, et
 *    seuls ceux que la ligne dessert vraiment sont visés. Le sens n'a donc pas à être déclaré, le
 *    quai le porte déjà — un arrêt desservi dans les deux sens y met simplement ses deux quais.
 *
 * Un quai inconnu du GTFS est ignoré avec un avertissement dans le journal.
 */
export type ServedStop = {
	alertId: string;
	routeId: string;
	stopIds: string[];
};

/** Quais desservis malgré l'info trafic qui les annonce supprimés (cf. {@link ServedStop}). */
export const SERVED_STOPS: ServedStop[] = [
	{ alertId: "23212", routeId: "TCAR:07", stopIds: ["TCAR:DRURO2", "TCAR:DRURO3"] },
	{ alertId: "22467", routeId: "TCAR:15", stopIds: ["TCAR:MARTA1"] },
	{ alertId: "315", routeId: "TCAR:15", stopIds: ["TCAR:MARTA4"] },
	{ alertId: "22083", routeId: "TCAR:20", stopIds: ["TCAR:BEAU10", "TCAR:BEAU3"] },
];

/**
 * Réseaux voisins dont le temps réel est relayé tel quel dans le feed, sous la même nomenclature que
 * TCAR : `ET:<réseau>:<course>` pour les trip updates, `VM:<réseau>:<véhicule>` pour les positions,
 * `<réseau>:<véhicule>` pour l'identifiant du véhicule. Courses, lignes et arrêts portent eux aussi
 * le préfixe du réseau, ajouté quand la source l'omet.
 *
 * Aucune vérification ici : ni flux de contrôle, ni girouette, ni suivi des mouvements. Seul le relevé
 * que la source elle-même a cessé de réhorodater est écarté (cf. {@link VEHICLE_STALENESS}).
 *
 *  - TAE passe par Cityway. Attention à l'orthographe : ses positions sont publiées sous
 *    `vehicule-tc-tr`, là où TCAR les publie sous `vehicle-tc-tr` — l'autre chemin répond 204 ;
 *  - TNI passe par Hanover, sans préfixe sur ses identifiants. Le numéro de parc y est le `label` du
 *    véhicule, son `id` étant celui du boîtier embarqué.
 *
 * Seule exception : TAE prête parfois à un véhicule la course d'un autre, et ses véhicules sont
 * verrouillés sur leur voiture (cf. `useRelayedBlockLocks`).
 */
export const RELAYED_NETWORKS: RelayedNetwork[] = [
	{
		provider: "TAE",
		tripUpdatesUrl: "https://api.mrn.cityway.fr/dataflow/horaire-tc-tr/download?provider=TAE&dataFormat=GTFS-RT",
		vehiclePositionsUrl: "https://api.mrn.cityway.fr/dataflow/vehicule-tc-tr/download?provider=TAE&dataFormat=GTFS-RT",
		vehicleNumber: "id",
		lockBlocks: true,
	},
	{
		provider: "TNI",
		tripUpdatesUrl: "https://mrn.geo3d.hanoverdisplays.com/api-1.0/gtfs-rt/trip-updates",
		vehiclePositionsUrl: "https://mrn.geo3d.hanoverdisplays.com/api-1.0/gtfs-rt/vehicle-positions",
		vehicleNumber: "label",
		lockBlocks: false,
	},
];

export const SERVICE_ALERTS_URL = "https://hexatransit.fr/datasets/services_rt/astuce/service_alerts.pb";
/**
 * Le GTFS de tout Astuce — TCAR, TAE et TNI —, et non plus celui de la seule TCAR : les modifications
 * se saisissent et se publient sur les lignes des trois réseaux. Ses identifiants portent tous le
 * préfixe de leur réseau (cf. `networkOf`).
 */
export const STATIC_GTFS_URL = "https://gtfs.bus-tracker.fr/astuce-global.zip";

/**
 * Fenêtre glissante des trip updates reconstruits depuis l'horaire théorique : toute course qui n'a
 * pas fini de circuler et part dans les vingt-quatre heures y annonce ses arrêts supprimés ou son
 * annulation. Le soir, elle porte donc déjà les courses du lendemain.
 */
export const TRIP_UPDATES_HORIZON = Temporal.Duration.from({ hours: 24 }).total("seconds");
/** Même fenêtre glissante pour les modifications de course, sur les sept jours à venir. */
export const TRIP_MODIFICATIONS_HORIZON = Temporal.Duration.from({ hours: 7 * 24 }).total("seconds");
/**
 * Sel de l'empreinte des modifications de course : il entre dans l'identifiant de chaque entité
 * `TM:` et de chaque tracé dévié qu'elle cite. Le changer renouvelle d'un coup tous ces identifiants,
 * sans rien changer d'autre — de quoi forcer un consommateur à oublier ce qu'il en a mis en cache.
 */
export const TRIP_MODIFICATIONS_ID_SALT = "2026-11-23";
/**
 * Durée pendant laquelle une course arrivée à son terminus garde, dans les deux fenêtres, ses arrêts
 * supprimés, son annulation et sa modification : le consommateur qui relit le feed juste après la fin
 * de la course doit encore y trouver ce qui l'a touchée.
 */
export const FINISHED_TRIP_RETENTION = Temporal.Duration.from({ hours: 1 }).total("seconds");

/**
 * Délai accordé à une course TCAR après son départ — celui qu'annoncent les trip updates, à défaut le
 * théorique — avant de la tenir pour non honorée faute de véhicule rattaché (cf. `useMissedTrips`).
 * Rien ne se conclut avant : ni sur les courses à venir, ni sur celle dont le véhicule part avec une
 * minute ou deux de retard, qu'on supprimerait puis rétablirait aussitôt.
 */
export const MISSED_TRIP_GRACE = Temporal.Duration.from({ minutes: 5 }).total("seconds");

/**
 * Courses que le SAE ne rattache à leur véhicule que bien après leur départ : le constat de course non
 * honorée (cf. `useMissedTrips`) part alors de leur passage à `attachedBy` plutôt que de leur départ, le
 * délai {@link MISSED_TRIP_GRACE} courant ensuite comme ailleurs. Le décalage est celui de l'horaire
 * théorique entre le premier arrêt et `attachedBy` ; le retard qu'annoncent les trip updates au départ
 * s'y reporte tel quel.
 *
 * Le métro Boulingrin > Technopôle n'apparaît sur sa course qu'autour d'Honoré de Balzac / Voltaire /
 * Garibaldi, un bon quart d'heure après son départ : jugé à Boulingrin, il serait supprimé à tort.
 * Jugé à Europe, juste avant, le délai de grâce le mène au-delà de Garibaldi sans trop attendre.
 *
 *  - `routeId` : identifiant GTFS de la ligne ;
 *  - `from`, `to` : noms GTFS du premier et du dernier arrêt de la course — les deux doivent
 *    correspondre, un service partiel (au départ d'Europe) n'est pas visé ;
 *  - `attachedBy` : nom GTFS de l'arrêt où le véhicule est rattaché au plus tard.
 *
 * Les noms se comparent normalisés (casse, accents, ponctuation). Un nom que le GTFS ne connaît pas ne
 * vise aucune course.
 */
export const LATE_ATTACHMENT_TRIPS: { routeId: string; from: string; to: string; attachedBy: string }[] = [
	{ routeId: "TCAR:90", from: "Boulingrin", to: "Technopôle", attachedBy: "Europe" },
];
/**
 * Temps sans véhicule rattaché au-delà duquel une course partie est orpheline, et supprimée (cf.
 * `useMissedTrips`) : celle qui perd le sien — le SAE le lâche le temps de quelques relevés, ou le
 * prête un instant à une autre course — ne l'est pas sur-le-champ.
 */
export const ORPHAN_TRIP_DELAY = Temporal.Duration.from({ minutes: 5 }).total("seconds");
/**
 * Nombre de courses de sa voiture que suit d'avance une course orpheline (cf. `useMissedTrips`) : une
 * voiture que personne n'a prise ne fera pas non plus les suivantes, et les voyageurs doivent le savoir
 * avant l'heure plutôt que cinq minutes après.
 */
export const ANTICIPATED_MISSED_TRIPS = 2;
/**
 * Battement au-delà duquel une voiture non honorée ne l'est plus d'avance (cf. {@link ANTICIPATED_MISSED_TRIPS}) :
 * entre l'arrivée d'une course et le départ de la suivante, il laisse le temps d'une relève, ou d'un
 * véhicule de remplacement.
 */
export const ANTICIPATED_MISSED_TRIP_GAP = Temporal.Duration.from({ hours: 1 }).total("seconds");
/**
 * Âge au-delà duquel le relevé d'un flux SAE — trip updates ou positions, d'après son
 * `header.timestamp` — ne permet plus de constater qu'une course manque : un flux figé n'annonce plus
 * les courses qui roulent, et toutes passeraient pour absentes.
 */
export const MISSED_TRIP_FEED_STALENESS = Temporal.Duration.from({ minutes: 3 }).total("seconds");
/**
 * Silence au-delà duquel plus aucun véhicule du flux des positions SAE n'a été mis à jour — d'après le
 * plus récent `vehicle.timestamp` — et une course sans véhicule ne prouve plus qu'elle manque : les
 * courses orphelines ne se constatent plus, et celles déjà constatées ne sont plus publiées supprimées
 * (cf. `useMissedTrips`). Le flux peut en effet planter en gardant un en-tête frais et une poignée de
 * véhicules figés depuis des heures.
 */
export const MISSED_TRIP_VEHICLE_SILENCE = Temporal.Duration.from({ minutes: 2, seconds: 30 }).total("seconds");
/**
 * Écart toléré entre l'instant d'un relevé et l'horaire théorique d'une course déviée pour que le
 * véhicule soit situé sur son itinéraire dévié : la position ne dit pas de quelle journée de service
 * relève sa course, l'heure la départage (cf. `detouredRun`). Large, pour couvrir les gros retards,
 * et bien en deçà des vingt-quatre heures qui séparent deux circulations du même `trip_id`.
 */
export const DETOUR_RUN_SLACK = Temporal.Duration.from({ hours: 3 }).total("seconds");

export const ALERTS_POLL_INTERVAL = Temporal.Duration.from({ minutes: 1 }).total("milliseconds");
/**
 * Intervalle de vérification de fraîcheur du GTFS statique : une simple requête HEAD compare la
 * signature (ETag/Last-Modified) et ne déclenche un retéléchargement que si le fichier a changé.
 * Fréquent à dessein — un GTFS périmé fait échouer la correspondance des identifiants d'arrêt.
 */
export const GTFS_CHECK_INTERVAL = Temporal.Duration.from({ minutes: 5 }).total("milliseconds");
export const ANTHROPIC_MODEL = "claude-haiku-5-5";
export const ALERT_CACHE_PATH = ".cache/alert-analysis.json";

/**
 * Fichier où le producteur relit et réécrit tout ce qu'il retient d'un relevé à l'autre. Un
 * redémarrage n'a rien d'exceptionnel — déploiement, mise à jour, incident — et sans cette mémoire
 * il se verrait dans le feed pendant de longues minutes (cf. `loadState`).
 */
export const STATE_CACHE_PATH = ".state.json";

/**
 * Base des modifications et des arrêts provisoires, saisis dans l'interface d'administration. Elle est
 * rangée dans `.cache`, déjà monté en volume — SQLite y pose aussi ses fichiers `-wal` et `-shm`,
 * qu'un montage fichier par fichier ne couvrirait pas.
 *
 * Un nouveau nom pour un nouveau schéma : les anciennes `detours.db` et `modifications.sqlite` portent
 * un historique de migrations que ce code ne rejoue plus, et une base neuve vaut mieux qu'une base lue
 * de travers.
 */
export const DETOURS_DB_PATH = ".cache/detours.sqlite";

/**
 * Base de l'historique des voitures : chaque journée de service telle que le GTFS la prévoyait, et ce
 * qu'il est advenu de chacune de ses courses (cf. `useServiceHistory`). Rien ne s'en efface. Rangée
 * dans `.cache` comme celle des modifications, pour la même raison ; une base à part, parce qu'elle
 * ne fait que grossir et que rien de ce qui se saisit n'en dépend.
 */
export const HISTORY_DB_PATH = ".cache/history.sqlite";
/**
 * Intervalle minimal entre deux réécritures du dernier relevé d'un véhicule sur une course : la base
 * n'a pas à suivre chaque relevé des positions, la minute suffit à dater une course (cf.
 * `useServiceHistory`). Le relevé qui suit le départ théorique s'écrit toujours, lui : c'est lui qui
 * prouve qu'elle est partie.
 */
export const HISTORY_WRITE_INTERVAL = Temporal.Duration.from({ minutes: 1 }).total("seconds");
/**
 * Fraîcheur au-delà de laquelle un véhicule ne réalise plus la course « en ce moment » : trois relevés
 * des positions manqués.
 */
export const HISTORY_LIVE_WINDOW = Temporal.Duration.from({ seconds: 30 }).total("seconds");
/**
 * Écart à l'horaire théorique au-delà duquel un véhicule publié sur une course n'en dit plus rien :
 * avant, il ne l'attend pas encore ; après, il n'y est resté que parce que le registre en rafraîchit la
 * position sur une ligne sans temps réel. Large, pour couvrir les gros retards.
 */
export const HISTORY_OBSERVATION_SLACK = Temporal.Duration.from({ hours: 1 }).total("seconds");
/**
 * Silence au-delà duquel le suivi d'un véhicule n'est plus continu : les arrêts qu'il a franchis entre
 * deux relevés aussi espacés ne se datent pas — le SAE fige des véhicules qui roulent, et la reprise les
 * daterait tous de l'instant où il les relâche (cf. `useServiceHistory`).
 */
export const HISTORY_PASSAGE_GAP = Temporal.Duration.from({ minutes: 1 }).total("seconds");
/**
 * Nombre d'arrêts franchis d'un relevé à l'autre au-delà duquel on ne les date pas non plus : dix
 * secondes n'en laissent franchir qu'un ou deux, davantage trahit un véhicule figé que la source a
 * continué de réhorodater.
 */
export const HISTORY_PASSAGE_JUMP = 3;

/**
 * Base de la timeline des véhicules : chaque position publiée, avec ce qu'on publiait alors du véhicule
 * — ligne, course, voiture, arrêt de référence, horaire et écart (cf. `useVehicleTimeline`). Une base à
 * part de l'historique des voitures : un véhicule n'y
 * écrit que ce que la sortie publie de neuf, mais elle grossit tout de même vite. Rien ne s'en efface.
 */
export const VEHICLE_TIMELINE_DB_PATH = ".cache/vehicle-timeline.sqlite";
/**
 * Heure locale où commence une journée d'exploitation de la timeline des véhicules : les services de
 * soirée passent minuit, et une journée coupée à minuit couperait leurs dernières courses.
 */
export const VEHICLE_TIMELINE_DAY_START = Temporal.Duration.from({ hours: 4 }).total("seconds");

/**
 * Identifiants de l'interface d'administration. Sans eux, l'interface n'est PAS montée du tout : une
 * page ouverte vaudrait moins qu'une page absente, et un mot de passe par défaut encore moins.
 */
export const ADMIN_USERNAME = process.env.ADMIN_USERNAME;
export const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

/**
 * Écart, en kilomètres, au-delà duquel le point de départ d'un tracé de déviation est SIGNALÉ comme
 * éloigné de l'itinéraire qu'il quitte. Ce n'est pas un refus : le tracé est publié quoi qu'il
 * arrive — une déviation sans tracé est bien pire qu'une déviation au raccord approximatif, et le
 * dessinateur voit le résultat dans l'éditeur. Le journal se contente donc de le mentionner.
 *
 * Large à dessein : on dessine à la souris, et le point de divergence tombe rarement pile sur la
 * polyligne.
 */
export const MAX_DETOUR_JUNCTION_OFFSET = 0.2;

/**
 * Écart, en kilomètres, en deçà duquel on considère qu'un tracé de déviation a REJOINT l'itinéraire
 * d'origine — et donc que la course le reprend au-delà.
 *
 * C'est ce qui décide de la reprise, à moins que le tronçon ne déclare le tracé « nouvelle fin » de
 * la course (cf. `DetourSegment.terminus`) : un tracé qui s'arrête loin de l'itinéraire s'y arrête
 * pour de bon, et le trajet publié s'achève là. Un terminus provisoire, une ligne coupée en deux se
 * dessinent ainsi sans rien déclarer — il suffit de ne pas ramener le tracé sur la ligne. La
 * déclaration ne sert qu'au cas que la géométrie ne peut pas trancher : une course qui s'arrête SUR
 * la ligne.
 *
 * Serré à dessein, et bien plus que {@link MAX_DETOUR_JUNCTION_OFFSET} qui ne fait, lui, que
 * SIGNALER un départ éloigné : ici on décide, et se tromper rallonge le trajet publié de tout ce qui
 * restait de la ligne. Cinquante mètres, c'est l'ordre de grandeur de l'écart entre une shape GTFS
 * simplifiée et l'axe de la rue qu'elle suit — soit « le tracé finit sur la ligne », et rien de plus
 * lâche.
 */
export const DETOUR_REJOIN_OFFSET = 0.05;

/**
 * Graphe routier tiré d'OpenStreetMap, dont l'éditeur de déviations se sert pour accrocher un tracé
 * aux rues. Il est rangé dans `.cache`, déjà monté en volume, et se construit à la main —
 * `pnpm build:graph` — à partir d'un extrait `.osm.pbf` qui, lui, ne vit pas dans le dépôt.
 *
 * Son ABSENCE est un état normal : l'éditeur retombe alors sur le seul dessin libre, et le reste du
 * producteur l'ignore complètement.
 */
export const ROAD_GRAPH_PATH = ".cache/road-graph.bin";

/**
 * Écart maximal, en kilomètres, entre un point cliqué et la rue sur laquelle on l'accroche. Au-delà,
 * on refuse plutôt que d'accrocher au hasard : cent cinquante mètres séparent déjà deux rues
 * parallèles, et un accrochage silencieux sur la mauvaise donnerait un itinéraire absurde.
 */
export const ROAD_SNAP_RADIUS = 0.15;

/**
 * Nombre de nœuds que la recherche d'itinéraire s'autorise à développer avant d'abandonner. Une
 * jambe de déviation fait quelques rues : dépasser ce plafond signifie que les deux points ne
 * communiquent pas — réseau coupé par la Seine, impasse à sens unique — et mieux vaut le dire tout
 * de suite que faire attendre l'éditeur.
 */
export const ROAD_ROUTING_MAX_EXPANSIONS = 200_000;

/**
 * L'interface d'administration, telle que `pnpm --filter web build` la construit — relative au dossier
 * de lancement, la racine du dépôt comme celle de l'image.
 */
export const ADMIN_UI_DIR = "dist/admin-ui";
