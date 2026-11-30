import type { RouteDto } from "@dto";
import { BanIcon } from "lucide-react";
import { useMemo, useState } from "react";

import { LineOption } from "@/components/line-badge";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatGtfsTime } from "@/lib/format";
import { useCancellableDepartures, useCancelTrip } from "@/lib/queries";

/**
 * Supprime une course TCAR à la main : on choisit la ligne, puis le sens, puis le départ, parmi ceux
 * partis depuis deux heures au plus ou prévus dans les six heures. La course est publiée supprimée pour
 * sa journée, quoi qu'il arrive, jusqu'à ce qu'on la rétablisse depuis la page.
 */
export function CancelTripDialog({ routes }: { routes: RouteDto[] }) {
	const [open, setOpen] = useState(false);
	const [routeId, setRouteId] = useState<string | null>(null);
	const [directionId, setDirectionId] = useState<number | null>(null);
	const [run, setRun] = useState<string | null>(null);
	const cancel = useCancelTrip();
	const departures = useCancellableDepartures(routeId, directionId);

	// Seules les lignes TCAR : le constat des courses non honorées ne porte que sur elles.
	const lines = useMemo(() => routes.filter((route) => route.routeId.startsWith("TCAR:")), [routes]);
	const route = lines.find((entry) => entry.routeId === routeId);
	const now = departures.data?.now ?? Math.floor(Date.now() / 1000);

	const reset = () => {
		setRouteId(null);
		setDirectionId(null);
		setRun(null);
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) reset();
			}}
		>
			<DialogTrigger asChild>
				<Button variant="outline" size="lg">
					<BanIcon data-icon="inline-start" />
					Supprimer une course
				</Button>
			</DialogTrigger>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>Supprimer une course</DialogTitle>
					<DialogDescription>
						La course est publiée supprimée pour sa journée, même si un véhicule s'y rattache, jusqu'à ce qu'on la
						rétablisse depuis cette page.
					</DialogDescription>
				</DialogHeader>

				<div className="flex flex-col gap-4">
					<label className="flex flex-col gap-1.5 text-[13px] font-medium text-strong">
						Ligne
						<Select
							value={routeId ?? ""}
							onValueChange={(next) => {
								setRouteId(next);
								setDirectionId(null);
								setRun(null);
							}}
						>
							<SelectTrigger className="w-full">
								<SelectValue placeholder="Choisir une ligne" />
							</SelectTrigger>
							<SelectContent>
								<SelectGroup>
									{lines.map((entry) => (
										<SelectItem key={entry.routeId} value={entry.routeId}>
											<LineOption route={entry} />
										</SelectItem>
									))}
								</SelectGroup>
							</SelectContent>
						</Select>
					</label>

					<label className="flex flex-col gap-1.5 text-[13px] font-medium text-strong">
						Direction
						<Select
							disabled={route === undefined}
							value={directionId === null ? "" : String(directionId)}
							onValueChange={(next) => {
								setDirectionId(Number(next));
								setRun(null);
							}}
						>
							<SelectTrigger className="w-full">
								<SelectValue placeholder="Choisir une direction" />
							</SelectTrigger>
							<SelectContent>
								<SelectGroup>
									{(route?.directions ?? []).map((direction) => (
										<SelectItem key={direction.directionId} value={String(direction.directionId)}>
											Vers {direction.headsigns.join(" / ") || `sens ${direction.directionId}`}
										</SelectItem>
									))}
								</SelectGroup>
							</SelectContent>
						</Select>
					</label>

					<label className="flex flex-col gap-1.5 text-[13px] font-medium text-strong">
						Départ
						<Select disabled={departures.data === undefined} value={run ?? ""} onValueChange={setRun}>
							<SelectTrigger className="w-full">
								<SelectValue
									placeholder={
										directionId === null
											? "Choisir d'abord une direction"
											: departures.isPending
												? "Chargement des départs…"
												: departures.data?.departures.length === 0
													? "Aucun départ entre il y a 2 h et dans 6 h"
													: "Choisir un départ"
									}
								/>
							</SelectTrigger>
							<SelectContent>
								<SelectGroup>
									{(departures.data?.departures ?? []).map((departure) => (
										<SelectItem key={departure.run} value={departure.run} disabled={departure.cancelled}>
											<span className="font-mono">{formatGtfsTime(departure.departure)}</span>
											<span className="truncate">
												{departure.origin} → {departure.destination}
											</span>
											{departure.vehicle === null ? null : (
												<span className="font-mono text-subtle">v. {departure.vehicle}</span>
											)}
											{departure.cancelled ? (
												<span className="text-subtle">déjà supprimée</span>
											) : departure.departsAt <= now ? (
												<span className="text-subtle">partie</span>
											) : null}
										</SelectItem>
									))}
								</SelectGroup>
							</SelectContent>
						</Select>
					</label>
				</div>

				<DialogFooter>
					<Button variant="outline" onClick={() => setOpen(false)}>
						Annuler
					</Button>
					<Button
						variant="destructive"
						disabled={run === null || cancel.isPending}
						onClick={() =>
							run !== null &&
							cancel.mutate(run, {
								onSuccess: () => {
									setOpen(false);
									reset();
								},
							})
						}
					>
						Supprimer la course
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
