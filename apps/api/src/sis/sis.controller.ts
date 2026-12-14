import { isoDay } from "../common/calendar-day";
import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from "@nestjs/common";
import { MODULES } from "@sms/types";
import { RequireModule } from "../auth/require-module.decorator";
import type { ContactDto, MedicalRecordDto, MyProfileDto, ProfileReviewPageDto, SisFamilyField, StudentProfileDto, SisCompletionDto, StudentGuardianDto } from "@sms/types";
import { pageNumber } from "../common/status-filter";
import { z } from "zod";
import { SIS_PERMISSIONS, ADMIN_PERMISSIONS } from "@sms/types";
import { RequirePermission } from "../auth/require-permission.decorator";
import { RequireStepUp } from "../auth/require-stepup.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { personName } from "../common/person-name";
import type { Principal } from "../integrity/integrity.foundation";
import { SisService } from "./sis.service";

// All :studentId paths are relationship-scoped in the service (teacher-of-student
// / parent-of-child / self / school staff); the permission only gates the verb.
const nullableStr = z.string().max(2000).nullish();
const profileSchema = z.object({
  admissionNumber: nullableStr,
  dateOfBirth: isoDay.nullish(),
  gender: nullableStr,
  phone: nullableStr,
  email: z.string().email().nullish(),
  addressLine1: nullableStr,
  addressLine2: nullableStr,
  city: nullableStr,
  state: nullableStr,
  country: nullableStr,
  postalCode: nullableStr,
  notes: nullableStr,
});
// The FAMILY's half only (SIS_FAMILY_PROFILE_FIELDS). `.strict()`: a key the
// family may not write — the admission number, the office's notes — is refused
// rather than silently dropped, so a client cannot believe it saved one.
export const familyProfileSchema = z
  .object({
    dateOfBirth: isoDay.nullish(),
    gender: nullableStr,
    phone: z.string().max(50).nullish(),
    email: z.union([z.string().email(), z.literal("")]).nullish(),
    addressLine1: nullableStr,
    addressLine2: nullableStr,
    city: z.string().max(200).nullish(),
    state: z.string().max(200).nullish(),
    country: z.string().max(200).nullish(),
    postalCode: z.string().max(40).nullish(),
  })
  .strict();
// Every family field is in the schema, and nothing else: compile-time.
type _FamilySchemaKeys = keyof z.infer<typeof familyProfileSchema>;
const _familySchemaIsComplete: Exclude<SisFamilyField, _FamilySchemaKeys> | Exclude<_FamilySchemaKeys, SisFamilyField> extends never ? true : never = true;
void _familySchemaIsComplete;

const contactSchema = z.object({
  name: personName(200),
  relationship: z.string().min(1).max(100),
  phone: z.string().min(1).max(50),
  email: z.string().email().nullish(),
  priority: z.number().int().min(1).max(99).optional(),
});
const contactUpdateSchema = contactSchema.partial();
const medicalSchema = z.object({
  bloodGroup: nullableStr,
  allergies: nullableStr,
  conditions: nullableStr,
  medications: nullableStr,
  dietaryNotes: nullableStr,
  notes: nullableStr,
});

const reviewSchema = z.object({ decision: z.enum(["PASS", "CHANGES"]), note: z.string().max(1000).nullish() });

@RequireModule(MODULES.SIS)
@Controller("students/:studentId")
export class SisController {
  constructor(private readonly sis: SisService) {}

  // --- profile ---
  @Get("profile")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_PROFILE_READ)
  getProfile(@CurrentPrincipal() p: Principal, @Param("studentId") studentId: string): Promise<StudentProfileDto> {
    return this.sis.getProfile(p, studentId);
  }

  @Put("profile")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_PROFILE_WRITE)
  upsertProfile(
    @CurrentPrincipal() p: Principal,
    @Param("studentId") studentId: string,
    @Body(new ZodValidationPipe(profileSchema)) body: z.infer<typeof profileSchema>,
  ) {
    return this.sis.upsertProfile(p, studentId, body);
  }

  /** The pupil, or their parent, saves the FAMILY's half of the profile. */
  @Put("profile/self")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_PROFILE_SELF)
  updateOwnProfile(
    @CurrentPrincipal() p: Principal,
    @Param("studentId") studentId: string,
    @Body(new ZodValidationPipe(familyProfileSchema)) body: z.infer<typeof familyProfileSchema>,
  ): Promise<MyProfileDto> {
    return this.sis.updateOwnProfile(p, studentId, body);
  }

  // --- emergency contacts ---
  /** What the pupil still has to fill in (drives the first-sign-in prompt). */
  @Get("profile/completion")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_PROFILE_READ)
  completion(@CurrentPrincipal() p: Principal, @Param("studentId") studentId: string): Promise<SisCompletionDto> {
    return this.sis.completion(p, studentId);
  }

  /** The pupil (or their parent) submits the finished profile for review. */
  @Post("profile/submit")
  // Either opens the route; the service narrows a family to their own pupil.
  @RequirePermission(SIS_PERMISSIONS.STUDENT_PROFILE_WRITE, SIS_PERMISSIONS.STUDENT_PROFILE_SELF)
  submitProfile(@CurrentPrincipal() p: Principal, @Param("studentId") studentId: string): Promise<SisCompletionDto> {
    return this.sis.submitProfile(p, studentId);
  }

  /**
   * STAGE 1 — the CLASS SUPERVISOR checks it. Gated on the read permission, not a
   * write one: authorisation here is the RELATIONSHIP (supervisor of a class the
   * pupil is in), which the service enforces, 404-not-403.
   */
  @Post("profile/supervisor-review")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_PROFILE_READ)
  supervisorReview(
    @CurrentPrincipal() p: Principal,
    @Param("studentId") studentId: string,
    @Body(new ZodValidationPipe(reviewSchema)) body: z.infer<typeof reviewSchema>,
  ) {
    return this.sis.supervisorReview(p, studentId, body.decision, body.note);
  }

  /** STAGE 2 — the SCHOOL ADMIN approves (rbac.manage: principal / school_admin). */
  @Post("profile/approve")
  @RequirePermission(ADMIN_PERMISSIONS.RBAC_MANAGE)
  approveProfile(@CurrentPrincipal() p: Principal, @Param("studentId") studentId: string) {
    return this.sis.approveProfile(p, studentId);
  }

  /**
   * The parent accounts linked to this pupil, and whether notices can reach
   * them. Same scope as the profile; audited like any read of a minor's record.
   */
  @Get("guardians")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_PROFILE_READ)
  guardians(
    @CurrentPrincipal() p: Principal,
    @Param("studentId") studentId: string,
  ): Promise<StudentGuardianDto[]> {
    return this.sis.listGuardians(p, studentId);
  }

  @Get("contacts")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_CONTACT_READ)
  listContacts(@CurrentPrincipal() p: Principal, @Param("studentId") studentId: string): Promise<ContactDto[]> {
    return this.sis.listContacts(p, studentId);
  }

  @Post("contacts")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_CONTACT_WRITE)
  addContact(
    @CurrentPrincipal() p: Principal,
    @Param("studentId") studentId: string,
    @Body(new ZodValidationPipe(contactSchema)) body: z.infer<typeof contactSchema>,
  ) {
    return this.sis.addContact(p, studentId, body);
  }

  @Patch("contacts/:contactId")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_CONTACT_WRITE)
  updateContact(
    @CurrentPrincipal() p: Principal,
    @Param("studentId") studentId: string,
    @Param("contactId") contactId: string,
    @Body(new ZodValidationPipe(contactUpdateSchema)) body: z.infer<typeof contactUpdateSchema>,
  ) {
    return this.sis.updateContact(p, studentId, contactId, body);
  }

  @Delete("contacts/:contactId")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_CONTACT_WRITE)
  removeContact(
    @CurrentPrincipal() p: Principal,
    @Param("studentId") studentId: string,
    @Param("contactId") contactId: string,
  ) {
    return this.sis.removeContact(p, studentId, contactId);
  }

  // --- medical (read + write both audited in the service) ---
  @Get("medical")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_MEDICAL_READ)
  getMedical(
    @CurrentPrincipal() p: Principal,
    @Param("studentId") studentId: string,
  ): Promise<MedicalRecordDto | null> {
    return this.sis.getMedical(p, studentId);
  }

  @Put("medical")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_MEDICAL_WRITE)
  @RequireStepUp()
  upsertMedical(
    @CurrentPrincipal() p: Principal,
    @Param("studentId") studentId: string,
    @Body(new ZodValidationPipe(medicalSchema)) body: z.infer<typeof medicalSchema>,
  ) {
    return this.sis.upsertMedical(p, studentId, body);
  }
}

/**
 * Collection-level SIS routes.
 *
 * Separate from `students/:studentId` because a queue is not about one pupil —
 * and the review chain had no collection route at all, which is why neither
 * review stage could be reached.
 */
@RequireModule(MODULES.SIS)
@Controller("students")
export class SisQueueController {
  constructor(private readonly sis: SisService) {}

  /**
   * Profiles waiting on THIS reviewer, with the stage decided server-side.
   *
   * Gated on the read permission, like `supervisor-review` itself: the
   * authorisation that matters is the RELATIONSHIP (supervising the pupil's
   * class) or `rbac.manage` for the approval stage, and the service applies
   * both. A caller with neither simply sees an empty queue.
   */
  /** The pupils whose profile the caller fills in as their family: themself,
   *  or their children. Bounded by the size of a family. */
  @Get("my-profiles")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_PROFILE_SELF)
  myProfiles(@CurrentPrincipal() p: Principal): Promise<MyProfileDto[]> {
    return this.sis.myProfiles(p);
  }

  @Get("profile-reviews")
  @RequirePermission(SIS_PERMISSIONS.STUDENT_PROFILE_READ)
  profileReviews(
    @CurrentPrincipal() p: Principal,
    @Query("page") page?: string,
  ): Promise<ProfileReviewPageDto> {
    return this.sis.profileReviewQueue(p, { page: pageNumber(page) });
  }
}
