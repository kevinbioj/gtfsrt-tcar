import type { LineDto, VehicleDayDto, VehiclePointDto, VehicleTrackDto } from "@dto";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { cn } from "cn";
import { ChevronLeftIcon, ChevronRightIcon, DownloadIcon, SearchIcon, WaypointsIcon } from "lucide-react";
import { useMemo } from "react";
import { CircleMarker, Polyline, Tooltip } from "react-leaflet";

import { LineBadge } from "@/components/line-badge";
import { BaseMap, FitTo } from "@/components/map";
import { FilterBar, PageHeader } from "@/components/page-header";
import { SectionCard } from "@/components/section-card";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiUrl } from "@/lib/api";
import { formatClock, plural, searchable } from "@/lib/format";
import type { LatLng } from "@/lib/geometry";
import { useVehicleDay, useVehicleTrack } from "@/lib/queries";

/** L'heure locale où commence une journée d'exploitation, comme côté serveur (`VEHICLE_TIMELINE_DAY_START`). */
const DAY_START_HOURS = 4;
/** Un silence plus long coupe le parcours : le véhicule n'était plus publié. */
const SEGMENT_GAP = 10 * 60;
/** La couleur d'un tronçon sans ligne : haut-le-pied, ou position seule. */
const NO_LINE_COLOR = "#7c8594";
/** Écarts, en secondes, à partir desquels un retard se signale, puis inquiète ; et une avance. */
const LATE = 180;
const VERY_LATE = 600;
const EARLY = -60;

/** VehicleStopStatus, tel qu'il se lit. */
const STOP_STATUS: Record<number, string> = { 0: "approche", 1: "à quai", 2: "vers" };

/** Un tronçon du parcours : des positions consécutives sur la même course — ou sans course, sous la même girouette. */
type Segment = {
	/** L'instant de sa première position : il le désigne dans l'URL. */
	key: number;
	tripId: string | null;
	routeId: string | null;
	directionId: number | null;
	block: string | null;
	label: string | null;
	points: VehiclePointDto[];
};

/** L'ordre des réseaux dans la liste ; un réseau inconnu vient après, par nom. */
const NETWORK_ORDER = ["TCAR", "TAE", "TNI"];

/** Les véhicules par réseau, dans l'ordre de {@link NETWORK_ORDER} ; chaque groupe garde l'ordre des numéros de parc. */
function groupsOf(vehicles: readonly VehicleDayDto[]): [string, VehicleDayDto[]][] {
	const groups = new Map<string, VehicleDayDto[]>();
	for (const vehicle of vehicles) groups.set(vehicle.network, [...(groups.get(vehicle.network) ?? []), vehicle]);
	const rank = (network: string) => {
		const index = NETWORK_ORDER.indexOf(network);
		return index < 0 ? NETWORK_ORDER.length : index;
	};
	return [...groups].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
}

/** La journée d'exploitation en cours : la date locale, la journée commençant à 4 h. */
function currentDay(): string {
	return new Date(Date.now() - DAY_START_HOURS * 3600_000).toLocaleDateString("sv-SE");
}

/**
 * La timeline des véhicules : le parcours de chaque véhicule du réseau, position par position, avec ce
 * qu'on publiait alors de lui — ligne, course, voiture, arrêt de référence, horaire et écart. À gauche les
 * véhicules de la journée ; à droite le parcours de celui qu'on ouvre, découpé en tronçons, sur la carte
 * et dans le détail.
 */
export function VehicleTimelinePage() {
	const search = useSearch({ from: "/vehicles" });
	const navigate = useNavigate({ from: "/vehicles" });
	const set = (change: Partial<typeof search>) =>
		navigate({ search: (current) => ({ ...current, ...change }), replace: true });

	const today = currentDay();
	const live = search.date === undefined || search.date === today;
	const day = useVehicleDay(search.date ?? null, live);
	const track = useVehicleTrack(search.vehicle ?? null, search.date ?? null, live);

	const dates = day.data?.dates ?? [];
	const current = day.data?.date ?? search.date ?? today;
	const previous = dates.findLast((date) => date < current);
	const next = dates.find((date) => date > current);
	const goTo = (date: string | undefined) =>
		set({ date: date === today ? undefined : date, segment: undefined, at: undefined });

	const lines = useMemo(
		() => new Map([...(day.data?.lines ?? []), ...(track.data?.lines ?? [])].map((line) => [line.routeId, line])),
		[day.data?.lines, track.data?.lines],
	);

	const query = searchable(search.q ?? "");
	const vehicles = (day.data?.vehicles ?? []).filter(
		(vehicle) =>
			query.length === 0 ||
			searchable(vehicle.number).includes(query) ||
			vehicle.routeIds.some((routeId) => searchable(lines.get(routeId)?.line ?? "") === query),
	);

	return (
		<>
			<PageHeader
				title="Timeline véhicules"
				description="Parcours de chaque véhicule du réseau : toutes ses positions publiées, avec la ligne, la course, la voiture, l'arrêt de référence, l'horaire et l'écart."
			>
				{track.data === undefined ? (
					<Button variant="outline" size="lg" disabled>
						<DownloadIcon data-icon="inline-start" />
						Exporter le parcours en CSV
					</Button>
				) : (
					<Button variant="outline" size="lg" asChild>
						<a
							href={apiUrl(
								`/vehicle-timeline/vehicles/${encodeURIComponent(track.data.vehicle.vehicleId)}/export?date=${track.data.date}`,
							)}
							download
						>
							<DownloadIcon data-icon="inline-start" />
							Exporter le parcours en CSV
						</a>
					</Button>
				)}
			</PageHeader>

			<FilterBar>
				<span className="flex items-center gap-1.5">
					<Button
						variant="outline"
						size="icon"
						aria-label="Journée précédente"
						disabled={previous === undefined}
						onClick={() => goTo(previous)}
					>
						<ChevronLeftIcon />
					</Button>
					<Input
						type="date"
						aria-label="Journée d'exploitation"
						className="w-40"
						value={current}
						min={dates[0]}
						max={dates.at(-1)}
						onChange={(event) => event.target.value && goTo(event.target.value)}
					/>
					<Button
						variant="outline"
						size="icon"
						aria-label="Journée suivante"
						disabled={next === undefined}
						onClick={() => goTo(next)}
					>
						<ChevronRightIcon />
					</Button>
					<Button variant="ghost" disabled={current === today} onClick={() => goTo(today)}>
						Aujourd'hui
					</Button>
				</span>
				<span className="text-[13px] text-muted-foreground">
					{day.data ? plural(day.data.vehicles.length, "véhicule") : " "} · la journée commence à 4 h
				</span>
			</FilterBar>

			<div className="grid min-h-0 flex-1 grid-cols-1 gap-4 p-4 lg:grid-cols-[280px_minmax(0,1fr)]">
				<div className="flex min-h-0 flex-col gap-2 rounded-lg border bg-card p-2 lg:sticky lg:top-4 lg:max-h-[calc(100vh-2rem)]">
					<label className="relative flex items-center">
						<SearchIcon aria-hidden="true" className="absolute left-2.5 size-4 text-muted-foreground" />
						<Input
							aria-label="Rechercher un véhicule"
							placeholder="Parc ou ligne"
							className="pl-8"
							value={search.q ?? ""}
							onChange={(event) => set({ q: event.target.value || undefined })}
						/>
					</label>
					<div className="flex min-h-0 flex-col gap-0.5 overflow-y-auto">
						{day.isPending ? (
							["a", "b", "c", "d", "e", "f"].map((key) => <Skeleton key={key} className="h-9 shrink-0" />)
						) : vehicles.length === 0 ? (
							<p className="m-0 p-3 text-[13px] text-muted-foreground">Aucun véhicule.</p>
						) : (
							groupsOf(vehicles).map(([network, members]) => (
								<section key={network} aria-label={`Réseau ${network}`} className="flex shrink-0 flex-col gap-0.5">
									<h2 className="sticky top-0 z-10 m-0 flex items-center gap-2 border-b bg-card px-2.5 py-1.5 text-xs font-semibold tracking-wider uppercase">
										{network || "Autres"}
										<span className="font-mono font-normal text-muted-foreground">{members.length}</span>
									</h2>
									{members.map((vehicle) => (
										<VehicleItem
											key={vehicle.vehicleId}
											vehicle={vehicle}
											lines={lines}
											selected={vehicle.vehicleId === search.vehicle}
											live={live && (day.data?.now ?? 0) - vehicle.lastAt < 120}
											onSelect={() => set({ vehicle: vehicle.vehicleId, segment: undefined, at: undefined })}
										/>
									))}
								</section>
							))
						)}
					</div>
				</div>

				<div className="flex min-w-0 flex-col gap-4">
					{search.vehicle === undefined ? (
						<Empty className="rounded-lg border bg-card">
							<EmptyHeader>
								<EmptyMedia variant="icon">
									<WaypointsIcon />
								</EmptyMedia>
								<EmptyTitle>Choisir un véhicule</EmptyTitle>
								<EmptyDescription>Son parcours de la journée s'affiche ici, position par position.</EmptyDescription>
							</EmptyHeader>
						</Empty>
					) : track.isPending ? (
						<Skeleton className="h-[480px]" />
					) : track.isError ? (
						<p className="m-0 rounded-lg border bg-card p-4 text-[13px] text-destructive">{track.error.message}</p>
					) : (
						<Track
							track={track.data}
							lines={lines}
							segmentKey={search.segment}
							at={search.at}
							live={live}
							onSegment={(segment) => set({ segment, at: undefined })}
							onPoint={(at) => set({ at })}
						/>
					)}
				</div>
			</div>
		</>
	);
}

function VehicleItem({
	vehicle,
	lines,
	selected,
	live,
	onSelect,
}: {
	vehicle: VehicleDayDto;
	lines: Map<string, LineDto>;
	selected: boolean;
	live: boolean;
	onSelect: () => void;
}) {
	return (
		<button
			type="button"
			onClick={onSelect}
			className={cn(
				"flex h-9 w-full shrink-0 items-center gap-2 rounded-md px-2.5 text-left hover:bg-muted",
				selected && "bg-accent hover:bg-accent",
			)}
		>
			<span className="w-11 shrink-0 text-right font-mono text-sm font-semibold">{vehicle.number}</span>
			<span
				title={live ? "Publié en ce moment" : undefined}
				className={cn("size-[7px] shrink-0 rounded-full", live ? "bg-success" : "bg-transparent")}
			/>
			{/* Les pictos tiennent sur la ligne : ceux qui n'y entrent pas se lisent au survol. */}
			<span
				className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden"
				title={vehicle.routeIds.map((routeId) => lines.get(routeId)?.line ?? routeId).join(", ")}
			>
				{vehicle.routeIds.map((routeId) => {
					const line = lines.get(routeId);
					return line ? <LineBadge key={routeId} line={line} size="sm" /> : null;
				})}
			</span>
			<span className="shrink-0 font-mono text-[11px] text-muted-foreground">
				{formatClock(vehicle.firstAt).slice(0, 5)}–{formatClock(vehicle.lastAt).slice(0, 5)}
			</span>
		</button>
	);
}

/** Le parcours d'un véhicule : la frise de ses tronçons, la carte, la liste des tronçons, et le détail de celui qu'on ouvre. */
function Track({
	track,
	lines,
	segmentKey,
	at,
	live,
	onSegment,
	onPoint,
}: {
	track: VehicleTrackDto;
	lines: Map<string, LineDto>;
	segmentKey: number | undefined;
	at: number | undefined;
	live: boolean;
	onSegment: (key: number) => void;
	onPoint: (at: number) => void;
}) {
	const segments = useMemo(() => segmentsOf(track.points), [track.points]);
	const selected = segments.find((segment) => segment.key === segmentKey) ?? segments.at(-1);
	const point =
		selected?.points.find((candidate) => candidate.recordedAt === at) ?? (live ? selected?.points.at(-1) : undefined);
	const colorOf = (segment: Segment) =>
		segment.routeId === null ? NO_LINE_COLOR : (lines.get(segment.routeId)?.color ?? NO_LINE_COLOR);

	const { vehicle } = track;
	const trips = new Set(track.points.flatMap((point) => (point.tripId === null ? [] : [point.tripId]))).size;

	return (
		<>
			<SectionCard
				title={
					<span className="flex items-baseline gap-2">
						<span className="font-mono">{vehicle.number}</span>
						<span className="text-[13px] font-normal text-muted-foreground">{vehicle.network}</span>
					</span>
				}
				hint={`${formatClock(vehicle.firstAt).slice(0, 5)}–${formatClock(vehicle.lastAt).slice(0, 5)} · ${plural(trips, "course")} · ${plural(vehicle.positions, "position")}`}
			>
				<DayBar segments={segments} selected={selected} colorOf={colorOf} lines={lines} onSelect={onSegment} />
			</SectionCard>

			<div className="h-[440px] overflow-hidden rounded-lg border">
				<BaseMap>
					{segments.map((segment) => (
						<Polyline
							key={segment.key}
							positions={segment.points.map((point): LatLng => [point.latitude, point.longitude])}
							pathOptions={{
								color: colorOf(segment),
								weight: segment === selected ? 5 : 3,
								opacity: segment === selected ? 0.95 : 0.3,
							}}
							eventHandlers={{ click: () => onSegment(segment.key) }}
						/>
					))}
					{selected?.points.map((candidate) => (
						<CircleMarker
							key={candidate.recordedAt}
							center={[candidate.latitude, candidate.longitude]}
							radius={3}
							pathOptions={{ color: "#fff", weight: 1, fillColor: colorOf(selected), fillOpacity: 1 }}
							eventHandlers={{ click: () => onPoint(candidate.recordedAt) }}
						>
							<Tooltip>{formatClock(candidate.recordedAt)}</Tooltip>
						</CircleMarker>
					))}
					{point ? (
						<CircleMarker
							center={[point.latitude, point.longitude]}
							radius={9}
							pathOptions={{
								color: "#111",
								weight: 2,
								fillColor: selected ? colorOf(selected) : NO_LINE_COLOR,
								fillOpacity: 1,
							}}
						>
							<Tooltip permanent direction="top" offset={[0, -8]}>
								{vehicle.number} · {formatClock(point.recordedAt)}
							</Tooltip>
						</CircleMarker>
					) : null}
					<FitTo
						points={(selected?.points ?? []).map((point): LatLng => [point.latitude, point.longitude])}
						token={`${vehicle.vehicleId}|${selected?.key ?? ""}`}
					/>
				</BaseMap>
			</div>

			<SectionCard title="Tronçons">
				<Table>
					<TableHeader>
						<TableRow>
							<TableHead className="text-xs">Ligne / course</TableHead>
							<TableHead className="w-20 text-xs">Voiture</TableHead>
							<TableHead className="w-28 text-xs">Publié</TableHead>
							<TableHead className="w-32 text-right text-xs">Écart début → fin</TableHead>
							<TableHead className="w-20 text-right text-xs">Positions</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{segments.map((segment) => {
							const line = segment.routeId === null ? undefined : lines.get(segment.routeId);
							return (
								<TableRow
									key={segment.key}
									data-state={segment === selected ? "selected" : undefined}
									className="cursor-pointer"
									onClick={() => onSegment(segment.key)}
								>
									<TableCell>
										<span className="flex min-w-0 items-center gap-2">
											{line ? (
												<LineBadge line={line} />
											) : (
												<span className="h-[22px] w-7 shrink-0 rounded-sm bg-neutral" />
											)}
											<span className="min-w-0 truncate">
												{segment.tripId === null ? (
													<span className="text-muted-foreground">
														Sans course{segment.label ? ` · ${segment.label}` : ""}
													</span>
												) : (
													<>
														{track.headsigns[segment.tripId] ?? "?"}
														<span className="ml-2 font-mono text-[11px] text-subtle">
															{segment.tripId.split(":").at(-1)}
														</span>
													</>
												)}
											</span>
										</span>
									</TableCell>
									<TableCell className="font-mono">{segment.block ?? "—"}</TableCell>
									<TableCell className="font-mono text-[13px]">
										{formatClock(segment.key).slice(0, 5)}–
										{formatClock(segment.points.at(-1)?.recordedAt ?? segment.key).slice(0, 5)}
									</TableCell>
									<TableCell className="text-right font-mono">
										<Delay delay={firstDelay(segment.points)} /> →{" "}
										<Delay delay={firstDelay([...segment.points].reverse())} />
									</TableCell>
									<TableCell className="text-right font-mono">{segment.points.length}</TableCell>
								</TableRow>
							);
						})}
					</TableBody>
				</Table>
			</SectionCard>

			{selected ? (
				<SectionCard
					title="Positions du tronçon"
					hint={`${formatClock(selected.key)} – ${formatClock(selected.points.at(-1)?.recordedAt ?? selected.key)}`}
				>
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead className="w-24 text-xs">Relevé</TableHead>
								<TableHead className="w-20 text-right text-xs">Âge</TableHead>
								<TableHead className="text-xs">Arrêt</TableHead>
								<TableHead className="text-xs">Arrêt de référence</TableHead>
								<TableHead className="w-20 text-right text-xs">Horaire</TableHead>
								<TableHead className="w-24 text-right text-xs">Écart</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{selected.points.map((candidate) => (
								<TableRow
									key={candidate.recordedAt}
									data-state={candidate === point ? "selected" : undefined}
									className="cursor-pointer"
									onClick={() => onPoint(candidate.recordedAt)}
								>
									<TableCell className="font-mono">{formatClock(candidate.recordedAt)}</TableCell>
									<Age point={candidate} />
									<TableCell className="truncate">
										{candidate.stopId === null ? (
											<span className="text-muted-foreground">—</span>
										) : (
											<>
												<span className="text-muted-foreground">
													{candidate.stopStatus === null ? "" : `${STOP_STATUS[candidate.stopStatus] ?? ""} `}
												</span>
												{track.stops[candidate.stopId] ?? candidate.stopId}
												{candidate.stopSequence === null ? null : (
													<span className="ml-1.5 font-mono text-[11px] text-subtle">#{candidate.stopSequence}</span>
												)}
											</>
										)}
									</TableCell>
									<TableCell className="truncate">
										{candidate.referenceStopId === null
											? "—"
											: (track.stops[candidate.referenceStopId] ?? candidate.referenceStopId)}
									</TableCell>
									<TableCell className="text-right font-mono">
										{candidate.scheduledAt === null ? "—" : formatClock(candidate.scheduledAt).slice(0, 5)}
									</TableCell>
									<TableCell className="text-right font-mono">
										<Delay delay={candidate.delay} precise />
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</SectionCard>
			) : null}
		</>
	);
}

/** La frise de la journée du véhicule : un bloc par tronçon, à la couleur de sa ligne, de sa première à sa dernière position. */
function DayBar({
	segments,
	selected,
	colorOf,
	lines,
	onSelect,
}: {
	segments: Segment[];
	selected: Segment | undefined;
	colorOf: (segment: Segment) => string;
	lines: Map<string, LineDto>;
	onSelect: (key: number) => void;
}) {
	const from = segments[0]?.key;
	const to = segments.at(-1)?.points.at(-1)?.recordedAt;
	if (from === undefined || to === undefined) return null;

	// Les heures pleines comprises dans la journée du véhicule.
	const span = Math.max(to - from, 60);
	const hours: number[] = [];
	for (let hour = Math.ceil(from / 3600) * 3600; hour <= to; hour += 3600) hours.push(hour);
	const left = (seconds: number) => `${((seconds - from) / span) * 100}%`;

	return (
		<div className="flex flex-col gap-1">
			<div className="relative h-8 rounded-md bg-muted">
				{segments.map((segment) => {
					const end = segment.points.at(-1)?.recordedAt ?? segment.key;
					const line = segment.routeId === null ? undefined : lines.get(segment.routeId);
					return (
						<button
							key={segment.key}
							type="button"
							title={`${line ? `Ligne ${line.line}` : "Sans course"} · ${formatClock(segment.key).slice(0, 5)}–${formatClock(end).slice(0, 5)}`}
							onClick={() => onSelect(segment.key)}
							className={cn(
								"absolute top-1 bottom-1 min-w-[3px] rounded-[3px]",
								segment === selected && "ring-2 ring-foreground ring-offset-1",
							)}
							style={{
								left: left(segment.key),
								width: `${((end - segment.key) / span) * 100}%`,
								backgroundColor: colorOf(segment),
							}}
						/>
					);
				})}
			</div>
			<div className="relative h-4 font-mono text-[11px] text-muted-foreground">
				{hours.map((hour) => (
					<span key={hour} className="absolute -translate-x-1/2" style={{ left: left(hour) }}>
						{formatClock(hour).slice(0, 2)}h
					</span>
				))}
			</div>
		</div>
	);
}

/**
 * L'âge de la position au relevé : le SAE réhorodate mal ses véhicules perdus, et une position vieille
 * d'une minute ou plus est figée.
 */
function Age({ point }: { point: VehiclePointDto }) {
	if (point.positionAt === null) return <TableCell className="text-right text-muted-foreground">—</TableCell>;
	const age = point.recordedAt - point.positionAt;
	return (
		<TableCell
			className={cn(
				"text-right font-mono",
				age >= 120 ? "text-destructive" : age >= 60 ? "text-warning-foreground" : "text-muted-foreground",
			)}
		>
			{age < 60 ? `${Math.max(0, age)} s` : `${Math.floor(age / 60)} min`}
		</TableCell>
	);
}

/** Un écart à l'horaire : « +3 min » de retard, « −1 min » d'avance ; à la seconde avec `precise`. */
function Delay({ delay, precise = false }: { delay: number | null; precise?: boolean }) {
	if (delay === null) return <span className="text-muted-foreground">—</span>;
	const sign = delay > 0 ? "+" : delay < 0 ? "−" : "";
	const magnitude = Math.abs(delay);
	const text = precise
		? `${sign}${Math.floor(magnitude / 60)}:${String(magnitude % 60).padStart(2, "0")}`
		: magnitude < 60
			? "0"
			: `${sign}${Math.round(magnitude / 60)} min`;
	return (
		<span
			className={cn(
				delay >= VERY_LATE
					? "text-destructive"
					: delay >= LATE
						? "text-warning-foreground"
						: delay <= EARLY
							? "text-info-foreground"
							: "text-muted-foreground",
			)}
		>
			{text}
		</span>
	);
}

/** Le premier écart connu parmi ces positions. */
function firstDelay(points: readonly VehiclePointDto[]): number | null {
	return points.find((point) => point.delay !== null)?.delay ?? null;
}

/**
 * Découpe le parcours en tronçons : une nouvelle course, une autre girouette sans course, ou un silence de
 * plus de {@link SEGMENT_GAP}, en ouvrent un nouveau.
 */
function segmentsOf(points: readonly VehiclePointDto[]): Segment[] {
	const segments: Segment[] = [];
	for (const point of points) {
		const last = segments.at(-1);
		const previous = last?.points.at(-1);
		const same =
			last !== undefined &&
			previous !== undefined &&
			point.recordedAt - previous.recordedAt <= SEGMENT_GAP &&
			last.tripId === point.tripId &&
			(point.tripId !== null || last.label === point.label);
		if (same) {
			last.points.push(point);
			continue;
		}
		segments.push({
			key: point.recordedAt,
			tripId: point.tripId,
			routeId: point.routeId,
			directionId: point.directionId,
			block: point.block,
			label: point.label,
			points: [point],
		});
	}
	return segments;
}
