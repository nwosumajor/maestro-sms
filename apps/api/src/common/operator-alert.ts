// =============================================================================
// Alert the platform's owners — ONE definition
// =============================================================================
// "Find every super_admin and tell them" was written eight times across the
// services (disputes, reconciliation, dunning, payment health, ledger integrity,
// message credits, settlement release, public onboarding) before this. New code
// calls this; converging the eight is a recorded follow-up (ENGINEERING-LOG,
// finance 7c part 2). Best-effort: an alert that fails never fails the work.
// =============================================================================

import type { Logger } from "@nestjs/common";
import type { PrivilegedDatabaseService } from "./privileged-database.service";
import type { NotificationService } from "../notifications/notification.service";

export async function alertPlatformOwners(
  deps: { privileged: PrivilegedDatabaseService; notifications: NotificationService; logger: Logger },
  msg: { title: string; body: string; data?: Record<string, unknown> },
): Promise<number> {
  try {
    const client = deps.privileged.client;
    if (!client) return 0;
    const owners = await client.user.findMany({
      where: { roles: { some: { role: { name: "super_admin" } } } },
      select: { id: true, schoolId: true },
    });
    for (const o of owners) {
      await deps.notifications.enqueue(
        { schoolId: o.schoolId, userId: o.id },
        { recipientId: o.id, type: "OPERATOR_ALERT", title: msg.title, body: msg.body, data: msg.data, channels: ["EMAIL"] },
      );
    }
    return owners.length;
  } catch (e) {
    deps.logger.warn(`operator alert failed: ${(e as Error).message}`);
    return 0;
  }
}
