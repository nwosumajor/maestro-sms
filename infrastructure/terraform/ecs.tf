# =============================================================================
# ECS Fargate — cluster, Cloud Map private discovery, and the web/api services
# plus a one-off migrate task definition. All tasks run in private subnets; only
# the web service is registered behind the ALB.
# =============================================================================

resource "aws_ecs_cluster" "main" {
  name = local.name

  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}

resource "aws_ecs_cluster_capacity_providers" "main" {
  cluster_name       = aws_ecs_cluster.main.name
  capacity_providers = ["FARGATE"]

  default_capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
  }
}

# --- Private service discovery: web → api over api.<project>.local -------------
resource "aws_service_discovery_private_dns_namespace" "main" {
  name = "${var.project}.local"
  vpc  = aws_vpc.main.id
}

resource "aws_service_discovery_service" "api" {
  name = "api"

  dns_config {
    namespace_id = aws_service_discovery_private_dns_namespace.main.id
    dns_records {
      type = "A"
      ttl  = 10
    }
    routing_policy = "MULTIVALUE"
  }

  health_check_custom_config {
    failure_threshold = 1
  }
}

# --- Shared secret wiring: container `secrets` pull from Secrets Manager -------
locals {
  ecr_api = aws_ecr_repository.this["api"].repository_url
  ecr_web = aws_ecr_repository.this["web"].repository_url

  secret_arns = { for k, s in aws_secretsmanager_secret.this : k => s.arn }
}

# --- API task definition ------------------------------------------------------
# --- The API's environment, shared with the privileged worker ------------------
# ONE definition: the worker runs the same code paths (email, storage, gateways,
# field crypto) and must see exactly the same configuration. Two hand-kept lists
# would drift, and the first sign would be a sweep that behaves differently from
# the button that runs it.
locals {
  app_environment = concat([
    { name = "NODE_ENV", value = "production" },
    { name = "API_PORT", value = "3001" },
    { name = "REDIS_HOST", value = aws_elasticache_replication_group.main.primary_endpoint_address },
    { name = "REDIS_PORT", value = "6379" },
    { name = "WEB_ORIGIN", value = "https://${var.domain_name}" },
    { name = "PUBLIC_WEB_URL", value = "https://${var.domain_name}" },
    { name = "DOCUMENTS_BUCKET", value = aws_s3_bucket.documents.bucket },
    { name = "AWS_REGION", value = var.region },
    { name = "STORAGE_PROVIDER", value = "s3" },
    # Recordings CDN (empty = off; see cdn-recordings.tf).
    { name = "CDN_RECORDINGS_DOMAIN", value = local.recordings_cdn == 1 ? aws_cloudfront_distribution.recordings[0].domain_name : "" },
    { name = "CDN_KEY_PAIR_ID", value = local.recordings_cdn == 1 ? aws_cloudfront_public_key.recordings[0].id : "" },
    # What a deliberate recording removal clears the edge cache with
    # (apps/api/src/documents/cdn-purge.ts); part of the all-or-none set.
    { name = "CDN_DISTRIBUTION_ID", value = local.recordings_cdn == 1 ? aws_cloudfront_distribution.recordings[0].id : "" },
    { name = "LOG_LEVEL", value = var.log_level },
    { name = "PAYSTACK_SETTLEMENT_SYNC", value = var.paystack_settlement_sync },
    # Empty values are treated as unset by the app (feature disabled) — safe
    # to wire unconditionally.
    { name = "EMAIL_PROVIDER", value = var.email_provider },
    { name = "EMAIL_FROM", value = var.email_from },
    { name = "EMAIL_REPLY_TO", value = var.email_reply_to },
    { name = "SMS_PROVIDER", value = var.sms_provider },
    { name = "TWILIO_ACCOUNT_SID", value = var.twilio_account_sid },
    { name = "TWILIO_FROM", value = var.twilio_from },
    { name = "TWILIO_WHATSAPP_FROM", value = var.twilio_whatsapp_from },
    { name = "SENTRY_DSN", value = var.sentry_dsn },
    ], var.redis_transit_encryption ? [
    { name = "REDIS_TLS", value = "true" },
  ] : [])
  app_secrets = concat([
    { name = "DATABASE_URL", valueFrom = local.secret_arns["db-app-url"] },
    { name = "AUTH_SECRET", valueFrom = local.secret_arns["auth-secret"] },
    { name = "AUTH_SECRET_PREVIOUS", valueFrom = local.secret_arns["auth-secret-previous"] },
    { name = "DATA_ENCRYPTION_KEY", valueFrom = local.secret_arns["data-encryption-key"] },
    { name = "PAYSTACK_SECRET_KEY", valueFrom = local.secret_arns["paystack-secret-key"] },
    { name = "STRIPE_SECRET_KEY", valueFrom = local.secret_arns["stripe-secret-key"] },
    { name = "STRIPE_WEBHOOK_SECRET", valueFrom = local.secret_arns["stripe-webhook-secret"] },
    { name = "EMAIL_API_KEY", valueFrom = local.secret_arns["email-api-key"] },
    { name = "TWILIO_AUTH_TOKEN", valueFrom = local.secret_arns["twilio-auth-token"] },
    { name = "METRICS_TOKEN", valueFrom = local.secret_arns["metrics-token"] },
    ], var.redis_transit_encryption ? [
    { name = "REDIS_PASSWORD", valueFrom = local.secret_arns["redis-auth-token"] },
    ] : [], var.recordings_cdn_private_key_pem != "" ? [
    { name = "CDN_PRIVATE_KEY", valueFrom = local.secret_arns["cdn-private-key"] },
    ] : [], var.db_read_replica_count > 0 ? [
    # ONLY with a real replica — see db_replica_url in secrets.tf.
    { name = "DATABASE_REPLICA_URL", valueFrom = local.secret_arns["db-replica-url"] },
  ] : [])
}

resource "aws_ecs_task_definition" "api" {
  family                   = "${local.name}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.api_cpu
  memory                   = var.api_memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.api_task.arn

  # Graviton (~20% cheaper vCPU-hour); images must match — deploy.yml builds
  # on an ARM runner. Flip var.cpu_architecture to X86_64 to roll back.
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  container_definitions = jsonencode([{
    name      = "api"
    image     = "${local.ecr_api}:${var.image_tag}"
    essential = true
    portMappings = [{
      containerPort = 3001
      protocol      = "tcp"
    }]
    environment = concat(local.app_environment, [{ name = "RUN_MODE", value = "server" }])
    # SECURITY: NO privileged database URL. Privileged work is sent to the
    # worker (apps/api/src/common/privileged-ops). Golden Rule #4.
    secrets = local.app_secrets
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.this["api"].name
        "awslogs-region"        = var.region
        "awslogs-stream-prefix" = "api"
      }
    }
  }])
}

# --- Web task definition ------------------------------------------------------
resource "aws_ecs_task_definition" "web" {
  family                   = "${local.name}-web"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.web_cpu
  memory                   = var.web_memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.web_task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  container_definitions = jsonencode([{
    name      = "web"
    image     = "${local.ecr_web}:${var.image_tag}"
    essential = true
    portMappings = [{
      containerPort = 3000
      protocol      = "tcp"
    }]
    environment = [
      { name = "NODE_ENV", value = "production" },
      { name = "PORT", value = "3000" },
      { name = "HOSTNAME", value = "0.0.0.0" },
      { name = "API_BASE_URL", value = "http://${local.api_service_dns}:3001" },
      { name = "AUTH_URL", value = "https://${var.domain_name}" },
      { name = "AUTH_TRUST_HOST", value = "true" },
      # connect-src must admit the bucket, or every browser upload (a PUT to a
      # presigned URL, virtual-hosted on AWS) is refused as "Failed to fetch".
      { name = "STORAGE_UPLOAD_ORIGINS", value = "https://${aws_s3_bucket.documents.bucket_regional_domain_name}" },
    ]
    secrets = [
      { name = "AUTH_SECRET", valueFrom = local.secret_arns["auth-secret"] },
      { name = "AUTH_SECRET_PREVIOUS", valueFrom = local.secret_arns["auth-secret-previous"] },
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.this["web"].name
        "awslogs-region"        = var.region
        "awslogs-stream-prefix" = "web"
      }
    }
  }])
}

# --- Migrate task: run once per release before flipping services --------------
# SECURITY: uses the PRIVILEGED migrate DB URL (separate role). It bootstraps the
# least-privilege `major_user` app role, applies migrations + RLS, then seeds.
resource "aws_ecs_task_definition" "migrate" {
  family                   = "${local.name}-migrate"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.api_task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  container_definitions = jsonencode([{
    name      = "migrate"
    image     = "${local.ecr_api}:${var.image_tag}"
    essential = true
    command   = ["./docker-entrypoint.sh", "migrate"]
    environment = [
      { name = "NODE_ENV", value = "production" },
      { name = "RUN_MODE", value = "migrate" },
    ]
    secrets = concat([
      { name = "DATABASE_URL", valueFrom = local.secret_arns["db-app-url"] },
      { name = "DATABASE_MIGRATE_URL", valueFrom = local.secret_arns["db-migrate-url"] },
      { name = "APP_DB_PASSWORD", valueFrom = local.secret_arns["db-app-password"] },
      { name = "AUTH_SECRET", valueFrom = local.secret_arns["auth-secret"] },
      { name = "DATA_ENCRYPTION_KEY", valueFrom = local.secret_arns["data-encryption-key"] },
      ],
      # The seed reads PLATFORM_OWNER_PASSWORD to give owner@sms.platform a usable
      # password. Injected ONLY while `platform_owner_password` is set: on a fresh
      # database nothing else ever makes the owner able to sign in, and left set
      # it would reset the owner's password on every release.
      var.platform_owner_password != "" ? [
        { name = "PLATFORM_OWNER_PASSWORD", valueFrom = local.secret_arns["platform-owner-password"] },
      ] : [],
    )
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.this["migrate"].name
        "awslogs-region"        = var.region
        "awslogs-stream-prefix" = "migrate"
      }
    }
  }])
}

# --- Services -----------------------------------------------------------------
resource "aws_ecs_service" "api" {
  name            = "${local.name}-api"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.api.arn
  desired_count   = var.api_desired_count
  launch_type     = "FARGATE"

  network_configuration {
    subnets         = [for s in aws_subnet.private : s.id]
    security_groups = [aws_security_group.api.id]
  }

  # REST stays on Cloud Map (web BFF → api privately). Cloud Map and the ALB are
  # additive: web reaches the API by service discovery, while the ALB forwards
  # ONLY /ws/* (see alb.tf listener rule) to these same tasks for live sockets.
  service_registries {
    registry_arn = aws_service_discovery_service.api.arn
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.api.arn
    container_name   = "api"
    container_port   = 3001
  }

  # Long-lived WebSockets: don't let a slow-draining socket trip the health
  # grace window during a fresh deploy.
  health_check_grace_period_seconds = 60

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  # Auto-scaling owns the live count after first apply (autoscaling.tf);
  # without this, every terraform apply would snap the fleet back to the floor.
  lifecycle {
    ignore_changes = [desired_count]

    # Each task holds its own pool, so the database sees api_max_count x the
    # limit at full scale-out. Past max_connections Postgres refuses new
    # connections for EVERYONE, so this fails the plan rather than the day
    # autoscaling reaches the top.
    precondition {
      # The WORKERS hold an app-role pool each too (the same db-app-url), plus a
      # privileged pool sized by Prisma's default for their CPU (2 x vCPU + 1).
      condition     = var.enable_rds_proxy || (var.api_max_count + var.worker_desired_count) * var.db_app_connection_limit + var.worker_desired_count * (2 * ceil(var.worker_cpu / 1024) + 1) <= var.db_app_connection_budget
      error_message = "(api_max_count + worker_desired_count) x db_app_connection_limit, plus the workers' privileged pools, exceeds db_app_connection_budget: at full scale-out the services would hold more connections than the database is budgeted for. Lower the limit, raise the budget with a larger db_instance_class, or enable_rds_proxy."
    }
  }

  # Must exist before the service can register targets (load_balancer).
  depends_on = [aws_elasticache_replication_group.main, aws_db_instance.main, aws_lb_listener.https]
}

resource "aws_ecs_service" "web" {
  name            = "${local.name}-web"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.web.arn
  desired_count   = var.web_desired_count
  launch_type     = "FARGATE"

  network_configuration {
    subnets         = [for s in aws_subnet.private : s.id]
    security_groups = [aws_security_group.web.id]
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.web.arn
    container_name   = "web"
    container_port   = 3000
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  lifecycle {
    ignore_changes = [desired_count]
  }

  depends_on = [aws_lb_listener.https]
}
