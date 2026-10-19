"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import type { PaymentEvidenceDto, Serialized } from "@sms/types";
import { Button } from "@/components/ui/button";
import { FileAttach, openFile } from "@/components/ui/file-attach";

/**
 * Proof of payment on a payment (stage 6c): a teller slip or a transfer
 * screenshot, for whoever gives the second signature. Through the ONE upload
 * component — the server reads the bytes before anything is recorded — and
 * opened through an audited, short-lived link. Nothing here is ever removed:
 * a wrong file is answered by the right one beside it.
 */
export function PaymentEvidencePanel({
  paymentId,
  evidence,
  canAdd,
}: {
  paymentId: string;
  evidence: Serialized<PaymentEvidenceDto>[];
  canAdd: boolean;
}) {
  const router = useRouter();
  const [err, setErr] = React.useState<string | null>(null);
  return (
    <div className="space-y-3">
      {evidence.length === 0 ? (
        <p className="text-sm text-muted-foreground">No proof of payment attached.</p>
      ) : (
        <ul className="space-y-1.5">
          {evidence.map((e) => (
            <li key={e.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="min-w-0 break-words">
                <span className="font-medium">{e.fileName}</span>{" "}
                <span className="text-xs text-muted-foreground">
                  · {Math.max(1, Math.round(e.sizeBytes / 1024))} KB · added by {e.uploadedByName ?? "staff"}
                </span>
              </span>
              <Button
                size="sm"
                variant="outline"
                className="h-7 px-2 text-xs"
                onClick={async () => {
                  setErr(null);
                  const failed = await openFile(`payments/${paymentId}/evidence/${e.id}`).catch(() => "Could not open the file.");
                  if (failed) setErr(failed);
                }}
              >
                Open
              </Button>
            </li>
          ))}
        </ul>
      )}
      {canAdd && (
        <FileAttach
          presignPath={`payments/${paymentId}/evidence/presign`}
          confirmPath={`payments/${paymentId}/evidence/confirm`}
          label="Attach a slip or screenshot"
          onAttached={() => router.refresh()}
        />
      )}
      {err && <p className="text-xs text-destructive">{err}</p>}
    </div>
  );
}
