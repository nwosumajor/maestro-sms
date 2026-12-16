import type { ModuleGuide } from "./guide-types";

// Running the school and the platform — accounts and roles, branding, security,
// privacy, analytics and search, feedback, the group console; sign-in and the
// public surface; and the platform operator's console.

export const SCHOOL_GUIDES: ModuleGuide[] = [
  {
    key: "administration",
    title: "Accounts, roles & administration",
    group: "Running the school",
    modules: [],
    roles: [
      { role: "School administrator / principal (rbac.manage)", does: "Creates staff accounts, assigns and removes roles, sets the staff MFA policy." },
      { role: "A different senior", does: "Approves any grant touching the junior-administrator tier." },
      { role: "Principal / school administrator (offline.sync.read)", does: "Reads the offline-sync report: what staff devices sent from their offline queue in the last 30 days, and what the server refused." },
    ],
    summary:
      "Staff accounts and roles. Nobody may remove their own administrator or principal role, the last managing role cannot be removed, and appointing a junior administrator is maker-checker. Role changes need the password again.",
    paths: ["/admin/users", "/admin/roles", "/admin/security", "/admin/offline-sync", "/dashboard", "/search", "/directory"],
    flows: [
      {
        title: "People and roles",
        steps: [
          { who: "Administrator", text: "List and create staff accounts (they receive a set-password link); see the roles available.", routes: ["GET /admin/users", "POST /admin/users", "GET /admin/roles"] },
          { who: "Administrator", text: "Assign or remove a role (password re-confirmed; your own managing role and the school's last one are protected; a junior-administrator grant becomes an approval).", routes: ["POST /admin/users/:userId/roles", "DELETE /admin/users/:userId/roles/:roleName"] },
          { who: "Administrator", text: "Require two-factor authentication for all staff.", routes: ["GET /admin/security/mfa-policy", "PUT /admin/security/mfa-policy"] },
        ],
      },
      {
        title: "Offline sync",
        steps: [
          { who: "Principal / administrator", text: "Admin → Offline sync: everything staff devices sent from their offline queue in the last 30 days (who, what, when it was done on the device, when it arrived, how late), what the server REFUSED and in its own words, anything stuck, and who last sent offline work. Read-only and audited; only the person who recorded an item can resend or fix it, on their own Sync page. Work still WAITING on a device cannot be listed — the server has not received it.", routes: ["GET /admin/offline-sync"] },
        ],
      },
      {
        title: "Finding things",
        steps: [
          { who: "Anyone", text: "The dashboard summary for your role — including, for an approver, the parent-onboarding, student-import and class-promotion batches waiting on them, which are not workflow requests and so are not in Approvals; the header search across pupils, staff, classes and invoices (only categories you may read, scoped to your pupils).", routes: ["GET /dashboard/summary", "GET /search"] },
          { who: "Staff", text: "The people directory.", routes: ["GET /directory/people", "GET /directory/search"] },
        ],
      },
    ],
  },
  {
    key: "security",
    title: "Security, audit & temporary access",
    group: "Running the school",
    modules: [],
    roles: [
      { role: "Everyone", does: "Two-factor authentication, password re-confirmation for sensitive actions." },
      { role: "Security reviewers (security.audit.read)", does: "Read the audit log, anomaly signals and the access recertification report." },
      { role: "Requester → a different approver", does: "Temporary elevation; or a senior hands over a duty they hold." },
    ],
    summary:
      "TOTP two-factor, step-up re-authentication (a 5-minute token), the audit log of every sensitive action, just-in-time elevation that expires and can never grant a platform or two-person-rule permission, and the access review.",
    paths: ["/security", "/auth"],
    flows: [
      {
        title: "Your own account",
        steps: [
          { who: "Anyone", text: "Sign in (10 attempts a minute per address; three failures lock the account until the platform operator unlocks it); refresh claims; change your password (forced every 30 days for staff).", routes: ["POST /auth/login", "GET /auth/refresh", "POST /auth/change-password"] },
          { who: "Anyone", text: "Enrol, verify or disable two-factor authentication; re-confirm your password for a sensitive action.", routes: ["GET /security/mfa/status", "POST /security/mfa/enroll", "POST /security/mfa/verify", "POST /security/mfa/disable", "POST /security/stepup"] },
        ],
      },
      {
        title: "Oversight",
        steps: [
          { who: "Security reviewer", text: "The audit log — newest first, paged, filtered by the school's days, a person, an action, a record type, or one record's whole history — anomaly signals, and who holds what (once a term).", routes: ["GET /security/audit", "GET /security/audit/actors", "GET /security/anomalies", "GET /security/recertification"] },
          { who: "Requester → approver", text: "Request temporary access (a different person approves; it expires); a senior may hand over a duty they already hold; either can be revoked.", routes: ["GET /security/elevation", "POST /security/elevation/request", "POST /security/elevation/:id/approve", "POST /security/elevation/delegate", "POST /security/elevation/:id/revoke"] },
        ],
      },
    ],
  },
  {
    key: "privacy",
    title: "Privacy, archives & compliance",
    group: "Running the school",
    modules: [],
    roles: [
      { role: "Families and staff", does: "Request an export of their data or its erasure." },
      { role: "Data-protection lead", does: "Reviews erasure requests, keeps the breach register, takes archives." },
    ],
    summary:
      "NDPR/GDPR rights — a scoped, audited data export and a reviewed erasure that keeps what the law requires; the breach register with the 72-hour clock from discovery; and session archives bounded to the session they are named for.",
    paths: ["/privacy"],
    flows: [
      {
        title: "Data-subject rights",
        steps: [
          { who: "Family / staff", text: "Export a pupil's data bundle; request erasure.", routes: ["GET /privacy/export/:studentId", "GET /privacy/erasure", "POST /privacy/erasure"] },
          { who: "Data-protection lead", text: "Review the erasure — financial and statutory records are kept.", routes: ["POST /privacy/erasure/:id/review"] },
        ],
      },
      {
        title: "Breaches and archives",
        steps: [
          { who: "Data-protection lead", text: "The compliance posture; record a breach (discovery time fixed), update it — silence past 72 hours shows as overdue.", routes: ["GET /privacy/compliance/posture", "GET /privacy/compliance/breaches", "POST /privacy/compliance/breaches", "PUT /privacy/compliance/breaches/:id", "POST /privacy/compliance/breach-deadlines/run"] },
          { who: "Administrator", text: "Take an archive of a session or term (password re-confirmed), download it; a sweep takes term archives.", routes: ["GET /privacy/archives", "POST /privacy/archives", "POST /privacy/archives/:id/download", "POST /privacy/archives/run-term-sweep"] },
        ],
      },
    ],
  },
  {
    key: "school-profile",
    title: "Branding, analytics & feedback",
    group: "Running the school",
    modules: ["analytics"],
    roles: [
      { role: "Administrator", does: "Uploads the logo and theme." },
      { role: "Staff / families", does: "Analytics for their scope; feedback to the platform." },
    ],
    summary: "The school's logo and theme (shown on sign-in, documents and the portal), role-scoped analytics for the period the page states, and feedback threads to the platform team.",
    paths: ["/schools/branding", "/public/schools/:slug/branding", "/analytics", "/feedback"],
    flows: [
      {
        title: "Branding",
        steps: [
          { who: "Administrator", text: "Upload or remove the logo (any image is squared, trimmed and resized in the browser first), set the colour from the chart, a hex code or sliders; everyone reads the branding.", routes: ["GET /schools/branding", "POST /schools/branding/logo", "DELETE /schools/branding/logo", "POST /schools/branding/theme", "GET /schools/branding/me", "GET /public/schools/:slug/branding"] },
        ],
      },
      {
        title: "Analytics and feedback",
        steps: [
          { who: "Staff / family", text: "Attendance, grades and fee collection for the chosen term — school-wide for staff, family-scoped for families; CSV export.", routes: ["GET /analytics/overview", "GET /analytics/overview.csv"] },
          { who: "Anyone", text: "Send feedback and follow the thread with the platform team.", routes: ["POST /feedback", "GET /feedback/mine", "GET /feedback/:id/thread", "POST /feedback/:id/reply"] },
        ],
      },
    ],
  },
  {
    key: "group",
    title: "Group console (multi-campus)",
    group: "Running the school",
    modules: ["group"],
    roles: [{ role: "Group director", does: "Reads cross-campus aggregates for the schools in their group." }],
    summary: "For a proprietor with several campuses: enrolment, attendance against registers due, collection and overdue money per campus, over the period chosen — aggregates only, never a pupil's record. Directorship is granted by the platform operator.",
    paths: ["/group"],
    flows: [
      {
        title: "Compare campuses",
        steps: [
          { who: "Director", text: "The group overview for a period, its CSV, and one campus in detail.", routes: ["GET /group/overview", "GET /group/overview.csv", "GET /group/schools/:schoolId"] },
        ],
      },
    ],
  },
  {
    key: "public",
    title: "Public pages & sign-up",
    group: "The platform",
    modules: [],
    roles: [{ role: "Anyone, signed out", does: "Browses schools and pricing, applies to a school, requests onboarding, accepts an invite, resets a password." }],
    summary: "The unauthenticated surface: rate-limited, and confined by the same row security a member of staff is.",
    paths: ["/public/schools", "/public/plan-pricing", "/public/onboarding-requests", "/public/invite", "/public/password-reset", "/public/recovery-email"],
    flows: [
      {
        title: "Before signing in",
        steps: [
          { who: "Visitor", text: "The school directory (paged and searched) and the live plan pricing.", routes: ["GET /public/schools", "GET /public/schools/by-slug", "GET /public/plan-pricing"] },
          { who: "Prospective school", text: "Request onboarding (with a referral code if you have one).", routes: ["POST /public/onboarding-requests"] },
          { who: "New user", text: "Accept an invite and set a password; request and confirm a password reset.", routes: ["POST /public/invite/accept", "POST /public/password-reset/request", "POST /public/password-reset/confirm"] },
          { who: "Any member", text: "Confirm a new email address from the link sent to it; only then do notices and reset links go there.", routes: ["POST /public/recovery-email/confirm"] },
        ],
      },
    ],
  },
  {
    key: "operator",
    title: "The operator console (platform)",
    group: "The platform",
    modules: [],
    roles: [
      { role: "Platform owner (super_admin)", does: "Everything below, including pricing, impersonation, credentials and hiring staff." },
      { role: "Platform manager", does: "Reads tenants; every other duty is lent by the owner for a bounded window." },
    ],
    summary:
      "Running every school from one console: onboarding and provisioning, subscriptions and region, school status and grace, accounts and support, pricing and revenue levers, payment channels, storage, jobs, ledger integrity, groups, platform staff and their lent duties — each write behind its own permission and password re-confirmation.",
    paths: ["/operator", "/health", "/metrics"],
    flows: [
      {
        title: "Onboard and manage schools",
        steps: [
          { who: "Operator", text: "Review onboarding requests; provision a school with its subscription and founding administrators (set-password links).", routes: ["GET /operator/onboarding-requests", "POST /operator/onboarding-requests/:id/status", "POST /operator/tenants", "POST /operator/tenants/:schoolId/admins", "GET /operator/admin-appointments"] },
          { who: "Operator", text: "The tenant registry (searched and paged), the directory, one school's profile; the attention list and billing alerts.", routes: ["GET /operator/tenants", "GET /operator/tenant-names", "GET /operator/directory", "GET /operator/schools/:schoolId/profile", "GET /operator/attention", "GET /operator/billing-alerts", "GET /operator/countries"] },
          { who: "Operator", text: "Change a school's plan and add-ons, region, status, or grace; hold or release settlement — a payout discharges every bill payment, prepayment, transfer to credit and admission form fee the platform holds for the school in that currency.", routes: ["GET /operator/tenants/:schoolId/subscription", "PUT /operator/tenants/:schoolId/subscription", "PUT /operator/tenants/:schoolId/region", "PUT /operator/tenants/:schoolId/status", "PUT /operator/tenants/:schoolId/grace", "GET /operator/tenants/:schoolId/settlement-holding", "POST /operator/tenants/:schoolId/settlement-release"] },
        ],
      },
      {
        title: "Support",
        steps: [
          { who: "Operator", text: "Look up a school's users; unlock an account; owner-only: reset a password or MFA, require MFA, change a user's status.", routes: ["GET /operator/tenants/:schoolId/users", "POST /operator/tenants/:schoolId/users/:userId/unlock", "POST /operator/tenants/:schoolId/users/:userId/reset-password", "POST /operator/tenants/:schoolId/users/:userId/mfa/reset", "PUT /operator/tenants/:schoolId/users/:userId/mfa-required", "PUT /operator/tenants/:schoolId/roles/:roleName/mfa-required", "PUT /operator/tenants/:schoolId/users/:userId/status"] },
          { who: "Owner", text: "Impersonate a user (time-limited, audited by name); read or export a school's pupils.", routes: ["POST /operator/impersonate", "GET /operator/tenants/:schoolId/students", "POST /operator/tenants/:schoolId/students/export"] },
          { who: "Operator", text: "The cross-tenant audit log and its export; feedback triage.", routes: ["GET /operator/audit", "GET /operator/audit/export.csv", "GET /operator/feedback", "GET /operator/feedback/:id/thread", "POST /operator/feedback/:id/reply", "POST /operator/feedback/:id/review", "POST /operator/feedback/bulk-review", "GET /operator/feedback/stats", "POST /operator/feedback/digest/run"] },
        ],
      },
      {
        title: "Revenue and payment channels",
        steps: [
          { who: "Owner", text: "Plan pricing and add-on pricing; the fee-collection take-rate; promo codes; agents and commissions.", routes: ["GET /operator/pricing", "PUT /operator/pricing", "GET /operator/addon-pricing", "PUT /operator/addon-pricing", "GET /operator/platform-fees", "PUT /operator/platform-fees", "GET /operator/promos", "POST /operator/promos", "PUT /operator/promos/:id/active", "GET /operator/agents", "POST /operator/agents", "PUT /operator/agents/:id/active", "GET /operator/commissions", "POST /operator/commissions/:id/paid"] },
          { who: "Owner", text: "Payment channels: switch rails, test them, check currency coverage and health.", routes: ["GET /operator/payment-channels", "PUT /operator/payment-channels", "POST /operator/payment-channels/:channel/test", "GET /operator/payment-channels/currency-coverage", "POST /operator/payment-channels/health/run"] },
          { who: "Operator", text: "Platform payments and their export; message credits per school (adjust, ledger, reconciliation); analytics and games adoption.", routes: ["GET /operator/payments", "GET /operator/payments/export.csv", "GET /operator/message-credits", "POST /operator/message-credits/:schoolId/adjust", "GET /operator/message-credits/:schoolId/ledger", "GET /operator/message-credits/reconciliation", "GET /operator/analytics", "GET /operator/games-analytics"] },
          { who: "Owner", text: "Revenue and cost per school: income from subscriptions, the cut of online fee payments and message-credit sales, against gateway fees, messages, storage, hosting and agent commissions. Calculated nightly into one row per school per month; set your own supplier prices, and recalculate on demand. A closed month keeps the prices it closed with.", routes: ["GET /operator/finance", "PUT /operator/finance/rates", "POST /operator/finance/rollup/run"] },
        ],
      },
      {
        title: "Operations",
        steps: [
          { who: "Operator", text: "Scheduled jobs with their last run, failures and backlog; ledger integrity (invoice status against payments) and correcting a label; index maintenance.", routes: ["GET /operator/jobs", "GET /operator/ledger-integrity", "POST /operator/ledger-integrity/run", "POST /operator/ledger-integrity/:invoiceId/rederive", "POST /operator/maintenance/index-bloat/run"] },
          { who: "Operator", text: "School groups: create, rename, members, directors.", routes: ["GET /operator/groups", "POST /operator/groups", "PATCH /operator/groups/:id", "DELETE /operator/groups/:id", "PUT /operator/groups/:id/members", "PUT /operator/groups/:id/directors", "GET /operator/groups/:id/director-candidates"] },
          { who: "Owner", text: "Platform staff: hire, invite, change status; lend duties for a bounded window and take them back; the role audit.", routes: ["GET /operator/platform-staff", "POST /operator/platform-staff", "POST /operator/platform-staff/:userId/invite", "PUT /operator/platform-staff/:userId/status", "POST /operator/platform-staff/:userId/revoke-duties", "GET /operator/platform-delegations", "GET /operator/platform-delegations/lendable", "POST /operator/platform-delegations", "POST /operator/platform-delegations/:id/revoke", "GET /operator/platform-role-audit", "DELETE /operator/platform-role-audit/:userId/:roleName"] },
          { who: "Infrastructure", text: "Liveness and metrics.", routes: ["GET /health", "GET /metrics"] },
        ],
      },
    ],
  },
];
