# =============================================================================
# The privileged WORKER — every queue, every sweep, and the API's privileged
# operations. Private subnets, NO inbound rule of any kind, no load balancer.
# =============================================================================
# SECURITY: this is the one long-lived service given the RLS-bypassing
# credential (`db-migrate-url`). The internet-facing API is NOT: it sends each
# `@RunsPrivileged` operation here BY NAME over Redis
# (apps/api/src/common/privileged-ops) and the worker refuses any name that is
# not a registered operation. A compromised API can therefore ask for the
# operations that exist — it cannot run SQL with the credential. Golden Rule #4.
#
# Same image as the API (`docker-entrypoint.sh worker`). It fails CLOSED at
# boot without the credential, and when an operation the API may send has no
# provider here — so a mis-wired deploy fails the circuit breaker, not a button.
# =============================================================================

resource "aws_security_group" "worker" {
  name        = "${local.name}-worker"
  description = "Privileged worker (no inbound)"
  vpc_id      = aws_vpc.main.id
  tags        = { Name = "${local.name}-worker" }
}

# Out only: RDS, Redis, S3, and the payment/email/SMS providers via NAT.
resource "aws_vpc_security_group_egress_rule" "worker_all" {
  security_group_id = aws_security_group.worker.id
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_ingress_rule" "rds_from_worker" {
  security_group_id            = aws_security_group.rds.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.worker.id
}

resource "aws_vpc_security_group_ingress_rule" "redis_from_worker" {
  security_group_id            = aws_security_group.redis.id
  ip_protocol                  = "tcp"
  from_port                    = 6379
  to_port                      = 6379
  referenced_security_group_id = aws_security_group.worker.id
}

resource "aws_ecs_task_definition" "worker" {
  family                   = "${local.name}-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.worker_cpu
  memory                   = var.worker_memory
  execution_role_arn       = aws_iam_role.execution.arn
  # The API's task role: the worker touches the same buckets and CDN the
  # operations it runs did when they ran in the API.
  task_role_arn = aws_iam_role.api_task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  container_definitions = jsonencode([{
    name        = "worker"
    image       = "${local.ecr_api}:${var.image_tag}"
    essential   = true
    command     = ["worker"]
    environment = concat(local.app_environment, [{ name = "RUN_MODE", value = "worker" }])
    secrets = concat(local.app_secrets, [
      # The privileged credential — here, and nowhere else that stays running.
      { name = "DATABASE_MIGRATE_URL", valueFrom = local.secret_arns["db-migrate-url"] },
    ])
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.this["worker"].name
        "awslogs-region"        = var.region
        "awslogs-stream-prefix" = "worker"
      }
    }
  }])
}

resource "aws_ecs_service" "worker" {
  name            = "${local.name}-worker"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.worker.arn
  desired_count   = var.worker_desired_count
  launch_type     = "FARGATE"

  network_configuration {
    subnets         = [for s in aws_subnet.private : s.id]
    security_groups = [aws_security_group.worker.id]
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  depends_on = [aws_elasticache_replication_group.main, aws_db_instance.main]
}
