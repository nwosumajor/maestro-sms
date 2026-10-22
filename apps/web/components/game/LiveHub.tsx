"use client";

import * as React from "react";
import Link from "next/link";
import type { OpenGameDto, RaceSummaryDto, Serialized } from "@sms/types";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { OpenDuels } from "./OpenDuels";
import { useLiveGame } from "./play-ui";

// =============================================================================
// The games hub's joinable lists, LIVE
// =============================================================================
// The hub rendered its open duels and class races once, on the server, and
// never again: a pupil waiting for a classmate's duel, or for the teacher's
// race to open, saw nothing until they reloaded. One socket per hub
// (`/ws/watch?mode=hub`) now follows the school's LOBBY channel — nudged after
// every commit that opens, fills, starts or closes a duel or race — and pushes
// both lists as the caller may see them (the same scoping as `GET /games/open`
// and `GET /races`). Polling is only the fallback, every 5 s, and never in a
// hidden tab.
// =============================================================================

export type HubView = {
  /** Null when the viewer may not play (no `game.play`) — not "none open". */
  openDuels: Serialized<OpenGameDto>[] | null;
  races: Serialized<RaceSummaryDto>[];
};

const HubContext = React.createContext<HubView | null>(null);

function useHub(): HubView {
  const view = React.useContext(HubContext);
  if (!view) throw new Error("LiveHub components must sit inside <LiveHubProvider>");
  return view;
}

export function LiveHubProvider({ initial, canPlay, children }: { initial: HubView; canPlay: boolean; children: React.ReactNode }) {
  // The fallback reads both lists, exactly as the page did; a refusal of either
  // is a refusal of the view (null), never an empty list asserted as fact.
  const fetchView = React.useCallback(async (): Promise<HubView | null> => {
    const [duels, races] = await Promise.all([
      canPlay ? fetch("/api/sms/games/open", { cache: "no-store" }) : Promise.resolve(null),
      fetch("/api/sms/races", { cache: "no-store" }),
    ]);
    if ((duels && !duels.ok) || !races.ok) return null;
    return {
      openDuels: duels ? ((await duels.json()) as Serialized<OpenGameDto>[]) : null,
      races: (await races.json()) as Serialized<RaceSummaryDto>[],
    };
  }, [canPlay]);
  const { data } = useLiveGame<HubView>("hub", "races", initial, { mode: "hub", fallbackMs: 5000, fetchView });
  return <HubContext.Provider value={data}>{children}</HubContext.Provider>;
}

/** The open-duels card: there when a duel is waiting, gone when none is — live. */
export function LiveOpenDuelsCard({ header, ctaClass }: { header: React.ReactNode; ctaClass: string }) {
  const { openDuels } = useHub();
  if (!openDuels || openDuels.length === 0) return null;
  return (
    <Card>
      {header}
      <CardContent className="p-0">
        <OpenDuels games={openDuels} ctaClass={ctaClass} />
      </CardContent>
    </Card>
  );
}

/**
 * The class-races card. A teacher who can open races always sees it (the form
 * lives here); a pupil sees it when there is a race to join — live either way.
 */
export function LiveRaceCard({ header, alwaysShow, children }: { header: React.ReactNode; alwaysShow: boolean; children?: React.ReactNode }) {
  const { races } = useHub();
  if (!alwaysShow && races.length === 0) return null;
  return (
    <Card>
      {header}
      <CardContent className="space-y-4">
        {races.length > 0 ? (
          <ul className="space-y-1.5">
            {races.map((r) => (
              <li key={r.id}>
                <Link
                  href={`/games/race/${r.id}`}
                  className="flex items-center justify-between rounded-md border border-border px-3 py-2 text-sm transition-colors hover:bg-accent"
                >
                  <span>
                    <span className="font-medium">{r.className ?? "Race"}</span>{" "}
                    <span className="text-muted-foreground">
                      · {r.difficultyLength} digits · {r.participantCount} racing
                    </span>
                    {r.joined && <span className="ml-2 text-xs text-primary">joined</span>}
                  </span>
                  <Badge variant={r.status === "ACTIVE" ? "default" : "secondary"}>{r.status}</Badge>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">No open races right now.</p>
        )}
        {children}
      </CardContent>
    </Card>
  );
}
