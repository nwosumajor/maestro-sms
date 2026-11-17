# =============================================================================
# Secrets Manager — every secret the tasks need. Generated here; never in code.
# ECS injects these into containers via the task execution role (see iam.tf).
# =============================================================================

# AUTH_SECRET (HS256 signing for the session/service/step-up/impersonation JWTs).
resource "random_password" "auth_secret" {
  length  = 64
  special = false
}

# DATA_ENCRYPTION_KEY — 32 random bytes, base64 (matches the app's field-crypto).
#
# THIS KEY MUST NEVER BE REGENERATED. It is not a credential that can be
# rotated by issuing a new one: every field-encrypted value in the database
# (medical records, salaries, payslips, bank details) can be read ONLY with
# this exact value, and database backups hold the same ciphertext, so a new key
# makes all of it unreadable for good. `prevent_destroy` makes Terraform REFUSE
# any plan that would destroy or replace it — a changed `byte_length`, a
# `-replace`, a taint, a refactor that renames the resource without a `moved`
# block — instead of quietly issuing a fresh one.
#
# It also lives in the Terraform STATE, and a state that is lost and rebuilt
# generates a new one. Two things cover that: the application records which key
# the database was written with and refuses to start with any other (see
# apps/api/src/foundation/key-check.ts), and the key is ESCROWED outside AWS
# (docs/RUNBOOK-BACKUP-RESTORE.md, "The encryption key").
resource "random_id" "data_encryption_key" {
  byte_length = 32

  lifecycle {
    prevent_destroy = true
  }
}

# METRICS_TOKEN — bearer token gating the Prometheus /metrics endpoint.
# SECURITY: the endpoint is OPEN when this is unset, so production always
# generates one; the scraper reads it from Secrets Manager.
resource "random_password" "metrics_token" {
  length  = 48
  special = false
}

locals {
  # App reads/writes go through the RDS Proxy pooler when enabled (transaction
  # pooling is safe — the tenant GUC is transaction-local; `?pgbouncer=true`
  # keeps Prisma from leaning on persistent prepared statements). Migrations
  # ALWAYS connect direct to the writer (DDL/advisory locks need a real session).
  #
  # The pool is sized HERE, explicitly, per task (see db_app_connection_limit):
  # left to Prisma's cpus x 2 + 1 it followed whatever the task reported.
  db_pool_params = "connection_limit=${var.db_app_connection_limit}&pool_timeout=${var.db_pool_timeout_seconds}"
  db_app_url     = var.enable_rds_proxy ? "postgresql://${var.db_app_username}:${random_password.db_app.result}@${aws_db_proxy.main[0].endpoint}:5432/${var.db_name}?pgbouncer=true&${local.db_pool_params}" : "postgresql://${var.db_app_username}:${random_password.db_app.result}@${aws_db_instance.main.address}:5432/${var.db_name}?${local.db_pool_params}"
  db_migrate_url = "postgresql://${var.db_master_username}:${random_password.db_master.result}@${aws_db_instance.main.address}:5432/${var.db_name}"
  # Read path: the replica endpoint when one exists. With NO replica the API is
  # not given this at all (ecs.tf) — handed the primary's URL, it opened a
  # SECOND pool against the primary and ran replica bookkeeping (an extra
  # query per write, a lag probe every second) for a replica that was not
  # there. The secret still holds the primary's URL so the key always exists.
  db_replica_url = var.db_read_replica_count > 0 ? "postgresql://${var.db_app_username}:${random_password.db_app.result}@${aws_db_instance.replica[0].address}:5432/${var.db_name}?${local.db_pool_params}" : local.db_app_url

  # Base secrets, plus the Redis auth token only when transit encryption is on.
  secret_values = merge(
    {
      # A migrated deployment brings its OWN secrets (variables.tf,
      # existing_*): its data was written with the escrowed key, and a key
      # generated here would open none of it. The generated values stay in the
      # state, untouched (prevent_destroy); a fresh database leaves these empty.
      "auth-secret"           = var.existing_auth_secret != "" ? var.existing_auth_secret : random_password.auth_secret.result
      "auth-secret-previous"  = var.auth_secret_previous
      "data-encryption-key"   = var.existing_data_encryption_key != "" ? var.existing_data_encryption_key : random_id.data_encryption_key.b64_std
      "db-app-url"            = local.db_app_url
      "db-migrate-url"        = local.db_migrate_url
      "db-replica-url"        = local.db_replica_url
      "db-app-password"       = random_password.db_app.result
      "paystack-secret-key"   = var.paystack_secret_key
      "stripe-secret-key"     = var.stripe_secret_key
      "stripe-webhook-secret" = var.stripe_webhook_secret
      "email-api-key"         = var.email_api_key
      "twilio-auth-token"     = var.twilio_auth_token
      "metrics-token"         = random_password.metrics_token.result
    },
    var.redis_transit_encryption ? {
      "redis-auth-token" = random_password.redis_auth[0].result
    } : {},
    # Bootstrap/recovery only — present ONLY while the variable is set, so a
    # release after it is cleared cannot re-apply an old password (see the
    # variable's description and PRODUCTION_DEPLOYMENT Step 5).
    # The recordings CDN's signing key — only when the CDN exists.
    var.recordings_cdn_private_key_pem != "" ? {
      "cdn-private-key" = var.recordings_cdn_private_key_pem
    } : {},
    var.platform_owner_password != "" ? {
      "platform-owner-password" = var.platform_owner_password
    } : {},
  )
}

resource "aws_secretsmanager_secret" "this" {
  for_each = local.secret_values
  name     = "${local.name}/${each.key}"

  # STATED, not left to the provider's default: a deleted secret stays
  # recoverable for thirty days (`aws secretsmanager restore-secret`). Zero would
  # make a deletion immediate and final, and one of these is the encryption key.
  recovery_window_in_days = 30
}

resource "aws_secretsmanager_secret_version" "this" {
  for_each      = aws_secretsmanager_secret.this
  secret_id     = each.value.id
  secret_string = local.secret_values[each.key]
}
