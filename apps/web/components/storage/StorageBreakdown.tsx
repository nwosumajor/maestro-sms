// =============================================================================
// StorageBreakdown — what a school stores, by kind (server-renderable)
// =============================================================================
// Shared by the school's own billing page and the operator's storage page, so
// the two cannot describe the same numbers differently. Files whose size was
// never recorded are COUNTED and said so — never shown as zero bytes.
// =============================================================================
import type { SchoolStorageDto, Serialized } from "@sms/types";

export function formatBytes(n: number): string {
  if (n >= 1024 ** 4) return `${(n / 1024 ** 4).toFixed(2)} TB`;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

type Usage = Pick<Serialized<SchoolStorageDto>, "totalBytes" | "totalFiles" | "unsizedFiles" | "categories" | "estimatedMonthlyUsd">;

export function StorageBreakdown({ usage }: { usage: Usage }) {
  const shown = usage.categories.filter((c) => c.files > 0);
  return (
    <div className="space-y-3">
      <p className="text-sm">
        <span className="text-lg font-semibold">{formatBytes(usage.totalBytes)}</span> in{" "}
        {usage.totalFiles.toLocaleString()} file{usage.totalFiles === 1 ? "" : "s"}
        {usage.unsizedFiles > 0 && (
          <span className="text-muted-foreground">
            {" "}
            — plus {usage.unsizedFiles.toLocaleString()} whose size was not recorded, so the true total is higher
          </span>
        )}
      </p>
      <p className="text-xs text-muted-foreground">
        About ${usage.estimatedMonthlyUsd.toFixed(2)} a month to keep at standard storage list price — an upper bound,
        since documents older than a year move to cheaper archive storage.
      </p>
      {shown.length === 0 ? (
        <p className="text-sm text-muted-foreground">No files stored yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-border text-left text-muted-foreground">
              <tr>
                <th className="py-2 pr-3 font-medium">Kind</th>
                <th className="py-2 pr-3 text-right font-medium">Files</th>
                <th className="py-2 text-right font-medium">Size</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((c) => (
                <tr key={c.key} className="border-b border-border last:border-0">
                  <td className="py-2 pr-3">{c.label}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">{c.files.toLocaleString()}</td>
                  <td className="py-2 text-right tabular-nums">
                    {c.unsizedFiles === c.files ? (
                      <span className="text-muted-foreground">not recorded</span>
                    ) : (
                      <>
                        {formatBytes(c.bytes)}
                        {c.unsizedFiles > 0 && <span className="text-muted-foreground"> + {c.unsizedFiles} unsized</span>}
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
