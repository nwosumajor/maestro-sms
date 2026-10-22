import { Injectable, Optional, type OnModuleInit } from "@nestjs/common";
import { EventEmitter } from "node:events";
import { RedisPubSubService } from "../common/redis-pubsub.service";

// =============================================================================
// GameEventsService — "a game changed" pub/sub (spec §10 real-time).
// =============================================================================
// The durable GameService stays the SOLE authority (Postgres + RLS + audit). When
// a mutation commits it announces the affected gameId here; the WebSocket gateway
// (GameSocketGateway) is the ONLY subscriber and re-reads the RLS-scoped, viewer-
// redacted view to push to connected clients. This carries NO game data and NO
// authority — just a gameId nudge — so it can never become a second source of
// truth or leak across tenants (the re-read enforces both).
//
// Cross-instance: in a multi-replica deployment a spectator may be connected to a
// DIFFERENT task than the one that committed the mutation. We fan the nudge out
// over Redis (RedisPubSubService) behind these same two methods — the producer
// delivers to its OWN local subscribers directly, remote tasks deliver via Redis.
// When Redis is absent the service degrades to the original process-local
// EventEmitter; nothing else changes.
//
// DISPATCH IS PER GAME. Every watching socket used to listen to every change
// and filter by id, so one move woke every socket on the task — O(sockets) per
// move, the cost growing with how many games are being played at once rather
// than with how many people watch THIS one. `onGame(id)` listens on that game's
// own event, so a move wakes only its own watchers. A LOBBY channel, keyed by
// school, carries "the list of joinable games changed" for the games hub — again
// a nudge, never data; the hub re-reads its own viewer-scoped lists.
// =============================================================================

const CHANGED_CHANNEL = "game:changed";
const LOBBY_CHANNEL = "game:lobby";

@Injectable()
export class GameEventsService implements OnModuleInit {
  private readonly emitter = new EventEmitter();

  constructor(@Optional() private readonly pubsub?: RedisPubSubService) {
    // Many concurrent sockets may subscribe; lift the default 10-listener cap.
    this.emitter.setMaxListeners(0);
  }

  onModuleInit(): void {
    // A mutation committed on another task must still nudge our local spectators.
    this.pubsub?.subscribe(CHANGED_CHANNEL, (payload) => {
      const gameId = (payload as { gameId?: string })?.gameId;
      if (gameId) this.emitLocal(gameId);
    });
    this.pubsub?.subscribe(LOBBY_CHANNEL, (payload) => {
      const schoolId = (payload as { schoolId?: string })?.schoolId;
      if (schoolId) this.emitter.emit(`lobby:${schoolId}`);
    });
  }

  /** Announce that `gameId` changed (called AFTER the mutation transaction commits). */
  emitChanged(gameId: string): void {
    this.emitLocal(gameId); // local subscribers, synchronously
    this.pubsub?.publish(CHANGED_CHANNEL, { gameId }); // other tasks, via Redis
  }

  /**
   * Announce that a school's JOINABLE games changed — a lobby opened, filled,
   * started, closed. Called after commit, beside `emitChanged`, by every path
   * that can move a game into or out of the hub's lists.
   */
  emitLobbyChanged(schoolId: string): void {
    this.emitter.emit(`lobby:${schoolId}`);
    this.pubsub?.publish(LOBBY_CHANNEL, { schoolId });
  }

  /** Subscribe to ONE game's changes. Returns an unsubscribe function. */
  onGame(gameId: string, listener: () => void): () => void {
    const event = `game:${gameId}`;
    this.emitter.on(event, listener);
    return () => this.emitter.off(event, listener);
  }

  /** Subscribe to one school's lobby changes. Returns an unsubscribe function. */
  onLobby(schoolId: string, listener: () => void): () => void {
    const event = `lobby:${schoolId}`;
    this.emitter.on(event, listener);
    return () => this.emitter.off(event, listener);
  }

  /** Subscribe to ALL game changes (diagnostics and tests). Prefer `onGame`. */
  onChanged(listener: (gameId: string) => void): () => void {
    this.emitter.on("changed", listener);
    return () => this.emitter.off("changed", listener);
  }

  private emitLocal(gameId: string): void {
    this.emitter.emit(`game:${gameId}`);
    this.emitter.emit("changed", gameId);
  }
}
