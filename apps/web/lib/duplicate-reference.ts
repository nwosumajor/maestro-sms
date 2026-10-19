// The API refuses a bank / teller reference another payment already carries
// (409, code DUPLICATE_REFERENCE) and names that payment. Both payment forms
// show the message and offer "it is a different payment — record it", which
// resends with `confirmDuplicateReference: true`. Reads a CLONE, so the caller
// can still hand the original response to `readApiError` for any other error.
export async function duplicateReferenceRefusal(res: Response): Promise<string | null> {
  if (res.status !== 409) return null;
  const body = (await res.clone().json().catch(() => null)) as { code?: string; message?: string } | null;
  return body?.code === "DUPLICATE_REFERENCE" ? body.message ?? "That reference is already on another payment." : null;
}
