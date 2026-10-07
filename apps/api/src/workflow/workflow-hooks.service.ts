// =============================================================================
// WorkflowHooksService — one-way "request finalized" fan-out
// =============================================================================
// Lets other modules (e.g. HR leave) react when a WorkflowRequest reaches a
// TERMINAL state, WITHOUT the workflow engine importing them (no cycle). A
// module registers a handler in onModuleInit; WorkflowService calls runFinalized
// inside the SAME tenant transaction, so the reaction is atomic with the
// transition. Mirrors the GameService→CompetitionService hook pattern.
// =============================================================================

import { Injectable, Logger } from "@nestjs/common";
import type { TenantTx } from "../integrity/integrity.foundation";

export interface FinalizedRequest {
  id: string;
  schoolId: string;
  type: string;
  /** Terminal state reached. */
  state: "APPROVED" | "REJECTED";
  payload: unknown;
  initiatorId: string;
}

export type FinalizedHandler = (tx: TenantTx, req: FinalizedRequest) => Promise<void>;
/** Runs AFTER the transition has committed — for side effects that must not sit
 *  inside the transaction, chiefly telling people. */
export type CommittedHandler = (req: FinalizedRequest) => Promise<void>;

@Injectable()
export class WorkflowHooksService {
  private readonly handlers: FinalizedHandler[] = [];
  private readonly committed: CommittedHandler[] = [];
  private readonly logger = new Logger("WorkflowHooks");

  /** Register a handler invoked when ANY request reaches APPROVED/REJECTED. */
  onFinalized(handler: FinalizedHandler): void {
    this.handlers.push(handler);
  }

  /** Run every handler in order, inside the caller's tenant transaction. */
  async runFinalized(tx: TenantTx, req: FinalizedRequest): Promise<void> {
    for (const handler of this.handlers) {
      await handler(tx, req);
    }
  }

  /**
   * Register a handler for AFTER a terminal transition has committed.
   *
   * The in-tx handlers above change data atomically with the decision; none of
   * them told anybody, and nothing could — a notification commits in its own
   * transaction, so sending one from inside would announce a state a later
   * failure rolled back. This is the place for that: the decision is already
   * real when it runs.
   */
  onCommitted(handler: CommittedHandler): void {
    this.committed.push(handler);
  }

  /** Never fatal: the transition is already committed, so a handler that fails
   *  is logged and the others still run. */
  async runCommitted(req: FinalizedRequest): Promise<void> {
    for (const handler of this.committed) {
      try {
        await handler(req);
      } catch (err) {
        this.logger.error(`after-commit handler failed for ${req.type} ${req.id}: ${(err as Error).message}`);
      }
    }
  }
}
