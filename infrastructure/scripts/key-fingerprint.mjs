#!/usr/bin/env node
// =============================================================================
// Is this copy of the encryption key the one the database was encrypted with?
// =============================================================================
// Prints the FINGERPRINT of a DATA_ENCRYPTION_KEY read from STDIN — the same
// value the application stores in `encryption_key_check.fingerprint` and
// compares at every start. Use it to prove an ESCROWED copy is still the right
// key, without starting anything and without the key touching a command line:
//
//   # the escrowed copy (from wherever it is kept), piped — never as an argument
//   cat /path/to/escrowed-key | node infrastructure/scripts/key-fingerprint.mjs
//
//   # what the database expects
//   psql "$DATABASE_MIGRATE_URL" -Atc 'SELECT fingerprint FROM encryption_key_check'
//
// The two lines must be identical. The fingerprint is safe to read aloud, paste
// into a ticket or store beside the backup: it is a keyed digest of a fixed
// label and cannot be turned back into the key.
//
// STDIN only, deliberately. A key passed as an argument lands in shell history
// and in the process list of every user on the machine.
// =============================================================================
import { createHmac } from "node:crypto";

if (process.argv.length > 2) {
  console.error("Pass the key on STDIN, never as an argument (arguments are visible in shell history and the process list).");
  process.exit(2);
}
let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
const raw = input.trim();
const key = Buffer.from(raw, "base64");
if (!raw || key.length < 32) {
  console.error(`That is not a usable key: it decodes to ${key.length} bytes and 32 are needed (is it the base64 value, whole?).`);
  process.exit(1);
}
// Must stay identical to keyFingerprint() in apps/api/src/foundation/field-crypto.ts;
// test/foundation/an-escrowed-key-can-be-checked.spec.ts drives this file to hold it there.
console.log(createHmac("sha256", key.subarray(0, 32)).update("sms-field-key-check-v1").digest("hex"));
