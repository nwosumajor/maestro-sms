/**
 * The help page and the leader's manual state the platform's FILE RULES — how
 * big, how many, how long kept, who approves — to the people who live by them.
 * A number typed into prose rots the day the constant moves, so each figure is
 * checked against the constant (or the source line) that enforces it, in BOTH
 * documents: two documents describing one product need one gate, or the careful
 * half is fixed and the other is left.
 */
import { readFileSync } from "fs";
import { join } from "path";
import {
  CV_RETENTION_MONTHS,
  DEFAULT_LATE_GRACE_MINUTES,
  DEFAULT_STAFF_RESUMPTION,
  MAX_LATE_GRACE_MINUTES,
  LMS_CONTENT_PUBLISH_CHAIN,
  GRADE_PUBLISH_CHAIN,
  MAX_MATERIAL_BYTES,
  MAX_RECORDING_BYTES,
  MAX_UPLOAD_BYTES,
  MAX_WORKFLOW_ATTACHMENTS,
  REJECTED_SUBMISSION_RETENTION_DAYS,
  WORKFLOW_ATTACHMENT_RETENTION_YEARS,
} from "@sms/types";
import { ABANDONED_UPLOAD_HOURS } from "../../src/documents/abandoned-upload.service";
import { stripComments } from "../support/strip-comments";

const ROOT = join(__dirname, "../../../..");
const HELP = stripComments(readFileSync(join(ROOT, "apps/web/app/(app)/help/page.tsx"), "utf8"));
// The manual is HTML: entities and tags out, so "1.5&nbsp;GB" reads as "1.5 GB".
const MANUAL = readFileSync(join(ROOT, "docs/ONBOARDING-MANUAL.html"), "utf8")
  .replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/g, " ")
  .replace(/&rsquo;/g, "'")
  .replace(/&[a-z]+;/g, " ")
  .replace(/\s+/g, " ");
const src = (p: string) => readFileSync(join(ROOT, "apps/api/src", p), "utf8");

const NUM = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
/** "6" or "six", as prose writes it. */
const n = (x: number) => `(?:${x}|${NUM[x] ?? x})`;
const MB = (bytes: number) => bytes / 1024 / 1024;
const GB = (bytes: number) => +(bytes / 1024 ** 3).toFixed(1);

/** A figure the code enforces and the words both documents must state it in. */
const RULES: Array<{ what: string; pattern: RegExp }> = [
  { what: `approval attachments kept ${WORKFLOW_ATTACHMENT_RETENTION_YEARS} years`, pattern: new RegExp(`${n(WORKFLOW_ATTACHMENT_RETENTION_YEARS)}[ -]years? after`, "i") },
  { what: `unsuccessful applicants' CVs kept ${CV_RETENTION_MONTHS} months`, pattern: new RegExp(`${n(CV_RETENTION_MONTHS)} months after (?:they were|being) turned down`, "i") },
  { what: `up to ${MAX_WORKFLOW_ATTACHMENTS} files on a request`, pattern: new RegExp(`up to ${n(MAX_WORKFLOW_ATTACHMENTS)} files`, "i") },
  { what: `recordings and videos up to ${GB(MAX_RECORDING_BYTES)} GB`, pattern: new RegExp(`${GB(MAX_RECORDING_BYTES)} ?GB`) },
  { what: `declined admission documents kept ${REJECTED_SUBMISSION_RETENTION_DAYS} days`, pattern: new RegExp(`${REJECTED_SUBMISSION_RETENTION_DAYS} days`) },
  { what: `unfinished uploads removed after ${ABANDONED_UPLOAD_HOURS} hours`, pattern: new RegExp(`${ABANDONED_UPLOAD_HOURS} hours`) },
];

describe("the guides state the file rules the code enforces", () => {
  it("read both documents (an empty string would satisfy nothing here, but say so)", () => {
    expect(HELP.length).toBeGreaterThan(20000);
    expect(MANUAL.length).toBeGreaterThan(50000);
  });

  for (const doc of [
    { name: "/help", text: HELP },
    { name: "the manual", text: MANUAL },
  ]) {
    for (const r of RULES) {
      it(`${doc.name}: ${r.what}`, () => expect(doc.text).toMatch(r.pattern));
    }
  }

  it(`the manual states the request-attachment limit: ${MB(MAX_UPLOAD_BYTES)} MB each`, () => {
    expect(MANUAL).toMatch(new RegExp(`${MB(MAX_UPLOAD_BYTES)} ?MB each|up to ${MB(MAX_UPLOAD_BYTES)} ?MB`));
  });

  it("the material and CV limits match the lines that enforce them", () => {
    // The material ceiling is the SHARED constant now (it was parsed out of the
    // service's source, the third copy of one figure).
    const material = MAX_MATERIAL_BYTES / 1024 / 1024;
    const cv = Number(/const MAX_CV_BYTES = (\d+) \* 1024 \* 1024/.exec(src("hr/recruitment.service.ts"))?.[1]);
    expect(material).toBeGreaterThan(0);
    expect(cv).toBeGreaterThan(0);
    expect(HELP).toMatch(new RegExp(`PDF of up to ${material} MB`));
    expect(MANUAL).toMatch(new RegExp(`PDFs of up to ${material} MB`));
    expect(MANUAL).toMatch(new RegExp(`a PDF of up to ${cv} MB`));
  });

  it("the approval chains are named as the engine runs them", () => {
    // Both chains are head teacher -> principal. The manual's table said
    // results were approved by "Principal or administrator", which the engine
    // has never done.
    for (const chain of [LMS_CONTENT_PUBLISH_CHAIN, GRADE_PUBLISH_CHAIN]) {
      expect(chain.map((s) => s.key)).toEqual(["HEAD", "PRINCIPAL"]);
    }
    expect(MANUAL).toMatch(/Publishing a term's results A teacher Head teacher, then the principal/);
    expect(MANUAL).toMatch(/Publishing lessons, materials and videos A teacher Head teacher \(or head of administration\), then the principal/);
    expect(MANUAL).not.toMatch(/Publishing grades A teacher Principal or administrator/);
    expect(HELP).toMatch(/goes to a head teacher \(or head of administration\), then to the principal/);
  });

  it("the school day's figures match the constants: default grace, its range, the staff default", () => {
    expect(HELP).toMatch(new RegExp(`grace in minutes \\(${DEFAULT_LATE_GRACE_MINUTES} unless you change it\\)`));
    expect(MANUAL).toMatch(new RegExp(`grace period in minutes \\(${DEFAULT_LATE_GRACE_MINUTES} unless you change it\\)`));
    expect(MANUAL).toMatch(new RegExp(`${DEFAULT_LATE_GRACE_MINUTES} minutes \\(0 ${MAX_LATE_GRACE_MINUTES}\\)`));
    expect(MANUAL).toMatch(new RegExp(`${DEFAULT_STAFF_RESUMPTION}, school time`));
  });

  it("both guides say a grey day is not counted as an absence", () => {
    expect(HELP).toMatch(/A grey day is not an absence/);
    expect(MANUAL).toMatch(/A grey day is a statement about the school, never about the child/);
  });
});
