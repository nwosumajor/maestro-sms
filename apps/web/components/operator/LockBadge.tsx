"use client";

// What a lock IS, said the same way on every operator screen. Locks are
// temporary and escalating (apps/api/src/auth/lockout.ts): most lift by
// themselves, and only the one at the 10th failure needs a person — a password
// reset by the owner, or an unlock here. A bare "locked" badge said neither.

import { Badge } from "@/components/ui/badge";
import { useFormat } from "@/components/shell/RegionProvider";

export function LockBadge({
  locked,
  lockReleasesAt,
  lockPermanent,
}: {
  locked: boolean;
  lockReleasesAt: string | null;
  lockPermanent: boolean;
}) {
  const fmt = useFormat();
  if (!locked) return null;
  return (
    <Badge
      variant="destructive"
      title={
        lockPermanent
          ? "Locked after 10 failed attempts. Lifted by a password reset (Forgot password) or by unlocking here."
          : "Temporarily locked after repeated failed attempts. It lifts by itself; unlocking here lifts it now."
      }
    >
      {lockPermanent || !lockReleasesAt ? "locked — needs unlock" : `locked until ${fmt.dateTime(lockReleasesAt)}`}
    </Badge>
  );
}
