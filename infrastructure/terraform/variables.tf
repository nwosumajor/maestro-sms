# =============================================================================
# Input variables
# =============================================================================

variable "project" {
  description = "Project/name prefix for all resources."
  type        = string
  default     = "sms"
}

variable "environment" {
  description = "Deployment environment (prod, staging, …)."
  type        = string
  default     = "prod"
}

variable "region" {
  description = "Primary AWS region."
  type        = string
  default     = "eu-west-1"
}

variable "azs" {
  description = "Availability zones (exactly 2 used)."
  type        = list(string)
  default     = ["eu-west-1a", "eu-west-1b"]
}

variable "vpc_cidr" {
  description = "VPC CIDR block."
  type        = string
  default     = "10.0.0.0/16"
}

# --- DNS / TLS ---------------------------------------------------------------
variable "domain_name" {
  description = "Public hostname for the app (e.g. app.school.example)."
  type        = string
}

variable "route53_zone_id" {
  description = "Route53 hosted zone ID that owns domain_name."
  type        = string
}

# --- Database ----------------------------------------------------------------
variable "db_instance_class" {
  description = "RDS instance class."
  type        = string
  default     = "db.t4g.small"
}

variable "db_allocated_storage" {
  description = "RDS allocated storage (GiB)."
  type        = number
  default     = 20
}

variable "db_read_replica_count" {
  description = "Number of RDS read replicas. 0 = single-DB; raise to offload read/report load off the primary writer at scale (paired with the app's DATABASE_REPLICA_URL)."
  type        = number
  default     = 0
}

variable "db_replica_instance_class" {
  description = "Instance class for read replicas (defaults to db_instance_class when null)."
  type        = string
  default     = null
}

variable "db_multi_az" {
  description = "Run RDS Multi-AZ (recommended for prod)."
  type        = bool
  default     = true
}

# --- The app's connection pool ------------------------------------------------
# Every API task holds its OWN Prisma pool, so what the database sees is
# tasks x limit. Prisma's default is cpus x 2 + 1 and it is not set anywhere
# else, which left the number to whatever a Fargate task happens to report.
#
# 8 is sized for the defaults here, not measured on them: a 0.5 vCPU task is
# CPU-bound long before 8 connections are busy (on an 8-thread laptop, 10 -> 20
# connections gained ~10% and 20 -> 40 nothing), and 10 tasks x 8 = 80 leaves
# db.t4g.small's ~190 ample headroom. Raise it with api_cpu, and raise
# db_app_connection_budget with the instance class.
variable "db_app_connection_limit" {
  description = "Prisma connection pool size PER API TASK (the URL's connection_limit)."
  type        = number
  default     = 8
  validation {
    condition     = var.db_app_connection_limit >= 1 && var.db_app_connection_limit <= 100
    error_message = "db_app_connection_limit must be between 1 and 100."
  }
}

variable "db_pool_timeout_seconds" {
  description = "How long a request waits for a pooled connection before the API answers 503 + Retry-After (the URL's pool_timeout)."
  type        = number
  default     = 10
}

variable "db_app_connection_budget" {
  description = "Connections the API fleet may hold on the primary at full scale-out (api_max_count x db_app_connection_limit must fit). Default is for db.t4g.small (~190 max_connections) less headroom for migrations, the privileged retention/dunning clients and an operator session; raise it with db_instance_class. Not checked when enable_rds_proxy is on — the proxy decouples the two."
  type        = number
  default     = 150
}

variable "enable_rds_proxy" {
  description = "Provision an RDS Proxy connection pooler and route the app (DATABASE_URL) through it. Off by default (small deployments connect direct); turn on to decouple Postgres connection count from ECS task count at scale."
  type        = bool
  default     = false
}

variable "db_name" {
  description = "Application database name."
  type        = string
  default     = "sms"
}

variable "db_master_username" {
  description = "RDS master user (the privileged MIGRATION role)."
  type        = string
  default     = "sms_migrator"
}

variable "db_app_username" {
  description = "Least-privilege application role (created by the migrate bootstrap)."
  type        = string
  default     = "major_user"
}

# --- Redis -------------------------------------------------------------------
variable "redis_node_type" {
  description = "ElastiCache node type."
  type        = string
  default     = "cache.t4g.micro"
}

variable "redis_transit_encryption" {
  description = "Enable in-transit TLS + an auth token on Redis. Recommended for prod; the app connects with TLS and REDIS_PASSWORD when on."
  type        = bool
  default     = false
}

# --- Compute -----------------------------------------------------------------
variable "api_cpu" {
  type    = number
  default = 512
}
variable "api_memory" {
  type    = number
  default = 1024
}
variable "api_desired_count" {
  type    = number
  default = 2
}
variable "web_cpu" {
  type    = number
  default = 512
}
variable "web_memory" {
  type    = number
  default = 1024
}
variable "web_desired_count" {
  type    = number
  default = 2
}

variable "api_max_count" {
  description = "Auto-scaling ceiling for the api service (floor = api_desired_count; bounds runaway-scale cost)."
  type        = number
  default     = 10
}

variable "web_max_count" {
  description = "Auto-scaling ceiling for the web service (floor = web_desired_count)."
  type        = number
  default     = 10
}

# --- Alerting / cost governance ----------------------------------------------
variable "alert_email" {
  description = "Email for CloudWatch alarm + budget notifications (SNS sends a confirmation link on first apply — CLICK IT or alerts go nowhere). Empty = topics exist but nothing subscribes."
  type        = string
  default     = ""
}

variable "monthly_budget_usd" {
  description = "AWS Budgets monthly cost ceiling (alerts at 80% actual / 100% forecast). Set ~20% above the expected profile spend."
  type        = number
  default     = 320
}

variable "db_connections_alarm_threshold" {
  description = "DatabaseConnections alarm threshold. db.t4g.small (2 GiB) allows ~210 connections; alarm at ~80% of the class limit. Raise when the instance class grows or RDS Proxy absorbs the pool."
  type        = number
  default     = 170
}

variable "cpu_architecture" {
  description = "Fargate CPU architecture. ARM64 (Graviton) is ~20% cheaper per vCPU-hour; the stack is ARM-clean (node:20-alpine multi-arch, bcryptjs pure-JS, Prisma ships linux-musl-arm64 engines). CI must build matching images (see deploy.yml runs-on). Flip to X86_64 to roll back."
  type        = string
  default     = "ARM64"
  validation {
    condition     = contains(["ARM64", "X86_64"], var.cpu_architecture)
    error_message = "cpu_architecture must be ARM64 or X86_64."
  }
}

variable "image_tag" {
  description = "Container image tag to deploy (set by CI to the git SHA)."
  type        = string
  default     = "latest"
}

# --- CI / CD -----------------------------------------------------------------
variable "github_repo" {
  description = "GitHub repo allowed to assume the deploy role, e.g. 'org/sms'."
  type        = string
}

# --- App secrets (provide real values out-of-band; never commit) -------------
# Every one of these defaults to "" = the feature degrades gracefully (the app
# treats an empty value as unset): Paystack/Stripe checkout 503s, email logs to
# stdout, SMS/WhatsApp channels fail soft.
variable "paystack_secret_key" {
  description = "Paystack secret key for online payments (empty disables it)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "existing_data_encryption_key" {
  description = "MOVING AN EXISTING DATABASE INTO AWS: the DATA_ENCRYPTION_KEY that database was written with (32 bytes, base64 — the ESCROWED key from the single server). When set, the tasks receive it instead of the key Terraform generated. Empty for a brand-new database. Once set for a migrated database it must STAY set: clearing it hands the tasks the generated key and the application refuses to start. See docs/RUNBOOK-AWS-MIGRATION.md."
  type        = string
  default     = ""
  sensitive   = true

  validation {
    # The ENCODED form, not base64decode(): Terraform decodes only to UTF-8 text,
    # and 32 random bytes are not text, so a decode-and-count check refused
    # EVERY real key. 32 bytes are always exactly 43 base64 characters + "=".
    condition     = var.existing_data_encryption_key == "" || can(regex("^[A-Za-z0-9+/]{43}=$", var.existing_data_encryption_key))
    error_message = "existing_data_encryption_key must be empty or 32 bytes encoded as base64 (what `openssl rand -base64 32` produces)."
  }
}

variable "existing_auth_secret" {
  description = "MOVING AN EXISTING DEPLOYMENT INTO AWS: the AUTH_SECRET the single server used. Optional — set, sessions and unexpired invite / password-reset links survive the move; empty, everybody signs in again. At least 32 characters."
  type        = string
  default     = ""
  sensitive   = true

  validation {
    condition     = var.existing_auth_secret == "" || length(var.existing_auth_secret) >= 32
    error_message = "existing_auth_secret must be empty or at least 32 characters."
  }
}

variable "enable_migration_bastion" {
  description = "A TEMPORARY, SSM-only instance for reaching the private database while moving data in (docs/RUNBOOK-AWS-MIGRATION.md). No SSH, no inbound rule. On for the move, OFF afterwards."
  type        = bool
  default     = false
}

variable "auth_secret_previous" {
  description = "PREVIOUS auth secret, accepted for token VERIFICATION only, during a graceful AUTH_SECRET rotation. Rotation: copy the current secret's value here, run `terraform apply -replace=random_password.auth_secret`, then clear this after 30 days (longest-lived token = 7d invites). Empty = no rotation window."
  type        = string
  default     = ""
  sensitive   = true
}

variable "platform_owner_password" {
  description = "BOOTSTRAP ONLY: the password the seed gives owner@sms.platform. Set it for the FIRST deploy, sign in, enrol TOTP and change the password in /account, then set this back to \"\" and apply again. While it is set, EVERY release's migrate task re-applies it (the seed's documented recovery path), undoing any change the owner made. Empty = the seed leaves the owner's password alone (and on a fresh database creates the account unusable)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "stripe_secret_key" {
  description = "Stripe secret key for USD/Enterprise subscription billing (empty disables it)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "stripe_webhook_secret" {
  description = "Stripe webhook endpoint signing secret (per-endpoint; set after registering the webhook in the Stripe dashboard)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "email_api_key" {
  description = "API key for the outbound email provider (Resend/Postmark). Empty = email logs to stdout."
  type        = string
  default     = ""
  sensitive   = true
}

variable "twilio_auth_token" {
  description = "Twilio auth token for SMS/WhatsApp delivery (empty disables those channels)."
  type        = string
  default     = ""
  sensitive   = true
}

# --- App config (plain env, not secret) --------------------------------------
variable "email_provider" {
  description = "Outbound email provider: 'resend' or 'postmark' (empty disables real sending)."
  type        = string
  default     = ""
}

variable "email_from" {
  # NO DEFAULT. An empty string is not "unset" once it reaches the task: the app
  # reads `EMAIL_FROM` as a VALUE, and "" is a value. This variable defaulting to
  # "" is how a deployment ends up sending every email with a blank From, which
  # the provider rejects and nobody here sees. Required when email_api_key is
  # set; the API refuses to boot on a blank or placeholder sender anyway.
  description = "From address for outbound email, on a sending domain VERIFIED with the provider (e.g. 'MAESTRO-SMS <no-reply@majormaestro.com>'). Required once email is enabled."
  type        = string
}

variable "email_reply_to" {
  # Optional, so "" is a legitimate value here: the app reads it with envOrNull,
  # and a blank reply-to means "none", which is the provider's own default.
  description = "Where replies to outbound email go (the sender is a no-reply), e.g. 'support@majormaestro.com'. Empty = no reply-to."
  type        = string
  default     = ""
}

variable "sms_provider" {
  description = "SMS/WhatsApp provider: 'twilio' (empty disables those channels)."
  type        = string
  default     = ""
}

variable "twilio_account_sid" {
  description = "Twilio account SID (not secret by itself; the auth token is)."
  type        = string
  default     = ""
}

variable "twilio_from" {
  description = "Twilio SMS sender (E.164 number or sender ID)."
  type        = string
  default     = ""
}

variable "twilio_whatsapp_from" {
  description = "Twilio WhatsApp sender (E.164; the app prefixes 'whatsapp:')."
  type        = string
  default     = ""
}

variable "sentry_dsn" {
  description = "Sentry DSN for API error tracking (empty disables Sentry)."
  type        = string
  default     = ""
}

variable "worker_desired_count" {
  # The privileged worker (worker.tf). One is enough for every sweep; two give
  # a privileged operation somewhere to run while one is being replaced. Jobs
  # are claimed atomically, so two never run the same one.
  description = "Number of privileged worker tasks."
  type        = number
  default     = 2
  validation {
    condition     = var.worker_desired_count >= 1
    error_message = "worker_desired_count must be at least 1 — without a worker no sweep runs and every privileged operation fails."
  }
}

variable "worker_cpu" {
  description = "Worker task CPU units."
  type        = number
  default     = 512
}

variable "worker_memory" {
  description = "Worker task memory (MiB)."
  type        = number
  default     = 1024
}

variable "paystack_settlement_sync" {
  # The daily Paystack settlement pull. "" = off, "dry-run" = read, attribute and
  # match the live account and REPORT, writing nothing; "on" = record. Rehearse
  # with dry-run first — the incident runbook, "switching the settlement pull on".
  description = "Paystack settlement pull mode: \"\" (off), \"dry-run\" or \"on\"."
  type        = string
  default     = ""
  validation {
    condition     = contains(["", "dry-run", "on"], var.paystack_settlement_sync)
    error_message = "paystack_settlement_sync must be \"\", \"dry-run\" or \"on\"."
  }
}

variable "log_level" {
  description = "API log level (pino)."
  type        = string
  default     = "info"
}

# --- Backup / archival retention ---------------------------------------------
variable "backup_weekly_retention_days" {
  description = "Retention for weekly AWS Backup recovery points."
  type        = number
  default     = 90
}

variable "backup_monthly_retention_days" {
  description = "Retention for monthly AWS Backup recovery points (archival)."
  type        = number
  default     = 365
}

variable "backup_vault_lock_enabled" {
  description = "Enable AWS Backup Vault Lock (immutable retention). Irreversible once the changeable window elapses — enable deliberately."
  type        = bool
  default     = false
}

# --- Documents bucket lifecycle ----------------------------------------------
variable "documents_noncurrent_retention_days" {
  description = <<-EOT
    How long a superseded/deleted object version survives in the documents
    bucket before S3 destroys it permanently.

    This is the window in which an accidental delete is recoverable, and it is
    ALSO the delay on every deletion the product promises — NDPR erasure, the
    integrity-telemetry purge, the declined-applicant sweep and lesson-recording
    retention all call DeleteObject, which on a VERSIONED bucket only writes a
    delete marker. Without this rule the bytes are kept for ever.

    Deliberately short: these are minors' records, so the fail-safe tightens.
    One working week is long enough to notice and undo an operator's mistake.
  EOT
  type        = number
  default     = 7
}

variable "documents_recording_tiering_days" {
  description = <<-EOT
    Days before a lesson RECORDING moves to S3 Intelligent-Tiering. Recordings
    are watched during the term and then only by a pupil revising, so they cool
    quickly; Intelligent-Tiering has no retrieval fee, which Standard-IA does,
    and the objects are few and large so the per-object monitoring fee is
    negligible. Scoped to the lms/ prefix for exactly that reason — the rest of
    the bucket is many small documents, where the monitoring fee is not.
  EOT
  type        = number
  default     = 30
}

variable "recordings_cdn_public_key_pem" {
  description = <<-EOT
    PEM public key CloudFront uses to verify the API's signed recording URLs.
    Empty (default) = no recordings CDN; recordings stay on presigned S3 URLs.
    Generate a pair with `openssl genrsa -out cdn.pem 2048` and
    `openssl rsa -pubout -in cdn.pem -out cdn.pub.pem`; set the PRIVATE half
    in `recordings_cdn_private_key_pem`.
  EOT
  type        = string
  default     = ""
}

variable "recordings_cdn_private_key_pem" {
  description = "PEM private key matching recordings_cdn_public_key_pem. Stored in Secrets Manager; read only by the API."
  type        = string
  default     = ""
  sensitive   = true
}

variable "documents_archive_tier_days" {
  description = <<-EOT
    Days before a stored DOCUMENT (report cards, vault files, approval
    attachments, discipline evidence, submissions, task files, CVs) moves to S3
    Glacier Instant Retrieval: same millisecond reads and the same API, ~80%
    cheaper storage, a per-GB retrieval fee — right for files that are kept for
    years and rarely opened after the first one. Objects under 128 KB are left
    in Standard, where Glacier IR's 128 KB minimum billable size would make them
    dearer. Recordings (lms/) have their own rule.
  EOT
  type        = number
  default     = 365
}
