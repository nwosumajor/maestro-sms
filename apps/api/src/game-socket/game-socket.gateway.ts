// =============================================================================
// GameSocketGateway — live game WebSockets hosted inside the SMS API (spec §11
// step 3: the real-time half of SMS integration).
// =============================================================================
// Attaches a `ws` server to the SAME http.Server Nest already listens on, via the
// `noServer` upgrade pattern so it claims ONLY `/ws/*` upgrades and leaves all
// other traffic to Express. Every handshake is authenticated against the shared
// Auth.js HS256 secret (the same token the HTTP API verifies) — an unauthenticated
// socket is closed 4401 before it reaches any service. Routing by path:
//   /ws/duel  → GameService   /ws/ring → RingService
//   /ws/race  → RaceService   /ws/arena → ArenaService
// The transport SERVICES are the shared @sms/game-transport core (also driven by
// the standalone apps/game-server); this gateway is the thin SMS-hosted shell.
//
// /ws/watch is different: a READ-ONLY spectator of a DURABLE duel. It does NOT use
// the in-memory transport — it subscribes to GameEventsService (commits to the
// Postgres-backed GameService) and pushes the same RLS-scoped, viewer-redacted
// view the HTTP GET returns. This is the §10 live-push bridge over the durable
// authority; the durable API stays the sole source of truth.
//
// Live game state is in-memory per the §10 model (transient: sockets, timers, the
// current match). Durable results persistence (GameResult/Standing) is a separate,
// later slice — this gateway owns only the live session.
// =============================================================================

import { Injectable, Logger, NotFoundException, Optional, type OnApplicationShutdown } from "@nestjs/common";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { InMemoryGameStore } from "@sms/game-engine";
import { GAME_PERMISSIONS, MODULES } from "@sms/types";
import {
  ArenaService,
  AuthError,
  GameService,
  RaceService,
  RingService,
  verifyJwt,
  type GamePrincipal,
} from "@sms/game-transport";
import type { Principal } from "../integrity/integrity.foundation";
import { verifyingSecrets } from "../auth/secrets";
import { SchoolStatusService } from "../foundation/school-status.service";
import { SCHOOL_SUSPENDED_CODE } from "@sms/types";
import { RolePermissionsService } from "../foundation/role-permissions.service";
import { ModuleEntitlementService } from "../foundation/module-entitlement.service";
import { GameService as DurableGameService } from "../game/game.service";
import { RingService as DurableRingService } from "../game/ring.service";
import { RaceService as DurableRaceService } from "../game/race.service";
import { CompetitionService as DurableCompetitionService } from "../game/competition.service";
import { UltimateService } from "../game/ultimate.service";
import { GameEventsService } from "../game/game-events.service";
import { LiveQuizService } from "../game/live-quiz.service";
import { HangmanService } from "../game/hangman.service";
import { TypingRaceService } from "../game/typing-race.service";
import { CheckersService } from "../game/checkers.service";
import { ChessService } from "../game/chess.service";

@Injectable()
export class GameSocketGateway implements OnApplicationShutdown {
  private readonly logger = new Logger(GameSocketGateway.name);

  // The durable, RLS-scoped game cores + their shared "game changed" pub/sub. The
  // /ws/watch path subscribes to changes and re-reads the viewer-redacted view
  // through these — so live pushes carry exactly what the HTTP GET would, never
  // more. One mode per durable getter; all share the single GameEventsService bus
  // (keyed by gameId, which is unique across modes).
  constructor(
    private readonly durableGames: DurableGameService,
    private readonly durableRings: DurableRingService,
    private readonly durableRaces: DurableRaceService,
    private readonly durableCompetitions: DurableCompetitionService,
    private readonly durableUltimate: UltimateService,
    // The classroom games. Each already announced every committed change; the
    // screens polled every 1.5 s anyway, because nothing here could read them.
    private readonly quizzes: LiveQuizService,
    private readonly hangman: HangmanService,
    private readonly typing: TypingRaceService,
    private readonly checkers: CheckersService,
    private readonly chess: ChessService,
    private readonly events: GameEventsService,
    private readonly rolePerms: RolePermissionsService,
    private readonly schoolStatus: SchoolStatusService,
    // The PLAN, as every REST game route checks it via @RequireModule(GAMES)
    // — WebSocket upgrades never pass through PermissionGuard (finding F79).
    // Optional last so the positional constructors in existing suites still
    // mean what they meant; absent, the plan is not consulted.
    @Optional() private readonly modules?: ModuleEntitlementService,
  ) {}

  /** Does this school's plan include GAMES? The owner is exempt, as in the guard. */
  private async gamesEnabled(p: { roles: string[]; schoolId: string }): Promise<boolean> {
    if (!this.modules || p.roles.includes("super_admin")) return true;
    return this.modules.isEnabled(p.schoolId, MODULES.GAMES);
  }

  // One process-local instance per mode (the shared transport-agnostic core).
  private readonly duel = new GameService({ store: new InMemoryGameStore() });
  private readonly ring = new RingService();
  private readonly race = new RaceService();
  private readonly arena = new ArenaService();

  private wss?: WebSocketServer;

  /** Attach to the running http server. Call once, after `app.listen()`. */
  attach(server: HttpServer): void {
    if (this.wss) return;
    this.wss = new WebSocketServer({ noServer: true });

    server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      const path = pathOf(request.url);
      // Claim only our namespace; other upgrades are left for other handlers.
      if (!path.startsWith("/ws/")) return;
      this.wss!.handleUpgrade(request, socket, head, (ws) => {
        this.wss!.emit("connection", ws, request);
      });
    });

    this.wss.on("connection", async (socket: WebSocket, request: IncomingMessage) => {
      const send = (msg: unknown) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
      };
      const url = new URL(request.url ?? "/", "http://localhost");
      const mode = pathOf(request.url).slice("/ws/".length);

      // SECURITY: identity comes ONLY from the verified token; tenant isolation and
      // display identity are enforced by the transport services from this principal.
      let principal: GamePrincipal;
      try {
        // Dual-secret rotation window (secrets.ts): try current, then previous.
        const secrets = verifyingSecrets();
        if (secrets.length === 0) throw new AuthError("auth is not configured");
        const token = url.searchParams.get("token") ?? "";
        let verified: GamePrincipal | null = null;
        let lastErr: unknown = null;
        for (const s of secrets) {
          try {
            verified = verifyJwt(token, s);
            break;
          } catch (e) {
            lastErr = e;
          }
        }
        if (!verified) throw lastErr ?? new AuthError("unauthorized");
        // Slim ws-ticket bearers carry ROLES only — expand to permissions here,
        // mirroring the REST guard (per-mode reads gate on permission below).
        if (verified.permissions.length === 0 && verified.roles.length > 0) {
          verified = { ...verified, permissions: await this.rolePerms.forRoles(verified.roles) };
        }
        principal = verified;
      } catch (err) {
        send({ type: "error", code: "UNAUTHORIZED", message: err instanceof AuthError ? err.message : "unauthorized" });
        socket.close(4401, "unauthorized");
        return;
      }

      // A SWITCHED-OFF SCHOOL REACHES NOTHING, INCLUDING OVER A SOCKET.
      //
      // The PermissionGuard runs on HTTP requests; a WebSocket upgrade never
      // touches it, so this path had its own answer to "is this tenant allowed
      // to be here" — and did not ask. A ticket minted moments before the
      // switch was thrown still opened a socket, and an ALREADY-OPEN one went
      // on pushing live state indefinitely, because a socket that never
      // reconnects is never re-authorised.
      //
      // super_admin is exempt here for the same reason it is exempt in the
      // guard: the lever that switches a school back on must not live inside
      // the thing it controls.
      if (!principal.roles.includes("super_admin") && !(await this.schoolStatus.isActive(principal.schoolId))) {
        send({ type: "error", code: SCHOOL_SUSPENDED_CODE, message: "This school's access is currently suspended." });
        socket.close(4403, "school suspended");
        return;
      }
      // Not on this school's plan: 404, the answer the REST routes give.
      if (!(await this.gamesEnabled(principal))) {
        socket.close(4404, "not found");
        return;
      }

      switch (mode) {
        case "duel":
          return this.wire(socket, this.duel.connect(send, principal), this.duel);
        case "ring":
          return this.wire(socket, this.ring.connect(send), this.ring);
        case "race":
          return this.wire(socket, this.race.connect(send), this.race);
        case "arena":
          return this.wire(socket, this.arena.connect(send), this.arena);
        case "watch":
          return this.watch(
            socket,
            send,
            principal,
            url.searchParams.get("gameId"),
            url.searchParams.get("mode"),
          );
        default:
          send({ type: "error", code: "NOT_FOUND", message: "unknown game mode" });
          socket.close(4404, "not found");
      }
    });

    this.logger.log("Game socket gateway attached at /ws/{duel,ring,race,arena,watch}.");
  }

  /**
   * Live spectator of a DURABLE game (the §10 push bridge), for every mode with a
   * durable id — `duel`, `ring`, `race`, `league`, `ultimate`, and the classroom
   * games `quiz`, `hangman`, `typing`, `checkers`, `chess` (the `mode` query
   * param; default `duel`) — plus `hub`, the school's joinable games, which has
   * no id and follows the school's lobby channel. Read-only: the socket never
   * mutates — the HTTP API stays the sole authority. On every committed change to
   * `gameId`, re-reads the RLS-scoped, viewer-redacted view via the matching
   * durable service and pushes it, so the wire carries exactly what the mode's
   * `GET` returns — no secrets, no cross-tenant rows, same per-viewer redaction.
   *
   * SECURITY: three checks, same as each HTTP path — the mode's coarse permission
   * (from the verified token), relationship scope + RLS inside the getter (a
   * non-participant or cross-tenant id reads back as 404, never 403), and the
   * token-derived identity (never the query).
   */
  private watch(
    socket: WebSocket,
    send: (msg: unknown) => void,
    principal: GamePrincipal,
    gameId: string | null,
    mode: string | null,
  ): void {
    // Per-mode: the coarse permission the HTTP GET enforces + its viewer-redacted
    // reader. ALL modes gate on game.leaderboard.read, mirroring the REST GETs —
    // the services still scope non-staff viewers to their own seat (participant
    // OR school-wide/moderator oversight), 404-not-403.
    // `league`/`ultimate` ids are competition ids, not game
    // ids; `ultimate` reads the CROSS-SCHOOL leaderboard — pseudonymous handles +
    // school names + scores only, no PII (the leaderboard DTO is the boundary).
    // `hub` has NO id: it is the school's joinable games (open duels + races), and
    // it follows the school's LOBBY channel rather than one game's.
    const readers: Record<
      string,
      { permission: string; read: (p: Principal, id: string) => Promise<unknown> }
    > = {
      duel: { permission: GAME_PERMISSIONS.LEADERBOARD_READ, read: (p, id) => this.durableGames.getGame(p, id) },
      ring: { permission: GAME_PERMISSIONS.LEADERBOARD_READ, read: (p, id) => this.durableRings.getRing(p, id) },
      race: { permission: GAME_PERMISSIONS.LEADERBOARD_READ, read: (p, id) => this.durableRaces.getRace(p, id) },
      league: { permission: GAME_PERMISSIONS.LEADERBOARD_READ, read: (p, id) => this.durableCompetitions.get(p, id) },
      ultimate: { permission: GAME_PERMISSIONS.LEADERBOARD_READ, read: (p, id) => this.durableUltimate.leaderboard(p, id) },
      // The classroom games — each mirrors its own `GET …/:id` exactly.
      quiz: { permission: GAME_PERMISSIONS.LEADERBOARD_READ, read: (p, id) => this.quizzes.getSession(p, id) },
      hangman: { permission: GAME_PERMISSIONS.LEADERBOARD_READ, read: (p, id) => this.hangman.getGame(p, id) },
      typing: { permission: GAME_PERMISSIONS.LEADERBOARD_READ, read: (p, id) => this.typing.getRace(p, id) },
      checkers: { permission: GAME_PERMISSIONS.LEADERBOARD_READ, read: (p, id) => this.checkers.getGame(p, id) },
      chess: { permission: GAME_PERMISSIONS.LEADERBOARD_READ, read: (p, id) => this.chess.getGame(p, id) },
      // The hub: each list only if the caller may read it — open duels need
      // game.play exactly as `GET /games/open` does; null says "not yours to see".
      hub: {
        permission: GAME_PERMISSIONS.LEADERBOARD_READ,
        read: async (p) => ({
          openDuels: p.permissions.includes(GAME_PERMISSIONS.PLAY) ? await this.durableGames.listOpenGames(p) : null,
          races: await this.durableRaces.listRaces(p),
        }),
      },
    };
    const reader = readers[mode ?? "duel"];
    if (!reader) {
      send({ type: "error", code: "BAD_REQUEST", message: "unknown watch mode" });
      socket.close(4400, "bad request");
      return;
    }
    if (!principal.permissions.includes(reader.permission)) {
      send({ type: "error", code: "FORBIDDEN", message: `missing ${reader.permission}` });
      socket.close(4403, "forbidden");
      return;
    }
    const isHub = mode === "hub";
    if (!gameId && !isHub) {
      send({ type: "error", code: "BAD_REQUEST", message: "gameId is required" });
      socket.close(4400, "bad request");
      return;
    }

    // The durable services want the full Principal shape; project it from the
    // token. permissions/roles ride along but the getter's guard is the seat + RLS.
    const p: Principal = {
      schoolId: principal.schoolId,
      userId: principal.userId,
      roles: principal.roles,
      permissions: principal.permissions,
    };

    let closed = false;
    const readOnce = async (): Promise<void> => {
      if (closed) return;
      try {
        // Re-asked on every push, not only at the handshake: this is the
        // socket's equivalent of the guard running on every request, and it is
        // what actually closes a connection that was already open when the
        // school was switched off. Cached (15s, invalidated on the operator
        // write), so it costs a map lookup on the ordinary path.
        if (!p.roles.includes("super_admin") && !(await this.schoolStatus.isActive(p.schoolId))) {
          send({ type: "error", code: SCHOOL_SUSPENDED_CODE, message: "This school's access is currently suspended." });
          closed = true;
          socket.close(4403, "school suspended");
          return;
        }
        // And the PLAN, re-asked on every push: a downgrade (or a past-due
        // fall to the floor) closes a socket that was already open (F79).
        if (!(await this.gamesEnabled(p))) {
          closed = true;
          socket.close(4404, "not found");
          return;
        }
        const game = await reader.read(p, gameId ?? "");
        if (!closed) send({ type: "state", game });
      } catch (err) {
        // 404 = not a participant / cross-tenant / gone. Don't leak which.
        if (err instanceof NotFoundException) {
          send({ type: "error", code: "NOT_FOUND", message: "game not found" });
        } else {
          this.logger.warn(`watch push failed for ${gameId ?? "hub"}: ${String(err)}`);
          send({ type: "error", code: "INTERNAL", message: "view unavailable" });
        }
        closed = true;
        socket.close(4404, "not found");
      }
    };

    // ONE READ AT A TIME, the last change always wins. Two moves a few
    // milliseconds apart used to start two reads in parallel; whichever finished
    // LAST was pushed last, so the slower, OLDER read could overwrite the newer
    // state on screen. Now a change during a read marks the socket dirty and
    // exactly one more read follows — every burst ends with a read that began
    // after its last change, and a flurry of moves costs two reads, not twenty.
    let reading = false;
    let dirty = false;
    const pushView = async (): Promise<void> => {
      if (reading) {
        dirty = true;
        return;
      }
      reading = true;
      try {
        do {
          dirty = false;
          await readOnce();
        } while (dirty && !closed);
      } finally {
        reading = false;
      }
    };

    // Subscribe to THIS game's commits only (or this school's lobby, for the hub).
    const unsubscribe = isHub
      ? this.events.onLobby(p.schoolId, () => void pushView())
      : this.events.onGame(gameId as string, () => void pushView());
    const teardown = () => {
      closed = true;
      unsubscribe();
    };
    socket.on("close", teardown);
    socket.on("error", teardown);

    // Push the current state immediately so a late joiner is in sync at once.
    void pushView();
  }

  /** Wire a socket's lifecycle to the connection id its service assigned. */
  private wire(
    socket: WebSocket,
    connId: string,
    svc: { handle: (id: string, raw: string) => void; disconnect: (id: string) => void },
  ): void {
    socket.on("message", (data: Buffer) => svc.handle(connId, data.toString()));
    socket.on("close", () => svc.disconnect(connId));
    socket.on("error", () => svc.disconnect(connId));
  }

  onApplicationShutdown(): void {
    this.duel.shutdown();
    this.ring.shutdown();
    this.race.shutdown();
    this.arena.shutdown();
    this.wss?.close();
  }
}

/** Normalize a request URL to its bare path (no query, no trailing slash). */
function pathOf(rawUrl: string | undefined): string {
  return new URL(rawUrl ?? "/", "http://localhost").pathname.replace(/\/+$/, "");
}
