# =============================================================================
# Migration bastion — a TEMPORARY way into the private database
# =============================================================================
# The database lives in the `data` subnets with no public address, and only the
# API tasks may reach it (security_groups.tf). Moving an existing database in
# (docs/RUNBOOK-AWS-MIGRATION.md) needs a client that can reach it for an hour,
# to restore the dump and to run migration-verify.sh against it.
#
# This is that client, and nothing more:
#  - NO SSH, NO KEY PAIR, NO INBOUND RULE. Reached only through AWS Systems
#    Manager port forwarding, which IAM authenticates and CloudTrail records.
#  - A t4g.nano in a PUBLIC subnet only so it reaches the SSM endpoints without
#    the NAT; with no inbound rule its public address accepts nothing.
#  - The database admits it on 5432 only while it exists.
#  - OFF by default (`enable_migration_bastion`). On for the move, off after:
#    an access path nobody needs is one nobody watches.
# =============================================================================

data "aws_ssm_parameter" "bastion_ami" {
  count = var.enable_migration_bastion ? 1 : 0
  # Amazon Linux 2023, ARM — resolved at plan time, so the image is current.
  name = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
}

data "aws_iam_policy_document" "bastion_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "migration_bastion" {
  count              = var.enable_migration_bastion ? 1 : 0
  name               = "${local.name}-migration-bastion"
  assume_role_policy = data.aws_iam_policy_document.bastion_assume.json
}

# Session Manager only. No S3, no Secrets Manager: the operator brings the dump
# and the credentials through the tunnel; the instance holds neither.
resource "aws_iam_role_policy_attachment" "migration_bastion_ssm" {
  count      = var.enable_migration_bastion ? 1 : 0
  role       = aws_iam_role.migration_bastion[0].name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "migration_bastion" {
  count = var.enable_migration_bastion ? 1 : 0
  name  = "${local.name}-migration-bastion"
  role  = aws_iam_role.migration_bastion[0].name
}

resource "aws_security_group" "migration_bastion" {
  count       = var.enable_migration_bastion ? 1 : 0
  name        = "${local.name}-migration-bastion"
  description = "Temporary SSM-only bastion for moving a database in. No inbound rules."
  vpc_id      = aws_vpc.main.id
  tags        = { Name = "${local.name}-migration-bastion" }
}

# Out to the SSM endpoints (443) and to the database (5432) — nothing else.
resource "aws_vpc_security_group_egress_rule" "migration_bastion_https" {
  count             = var.enable_migration_bastion ? 1 : 0
  security_group_id = aws_security_group.migration_bastion[0].id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_vpc_security_group_egress_rule" "migration_bastion_db" {
  count                        = var.enable_migration_bastion ? 1 : 0
  security_group_id            = aws_security_group.migration_bastion[0].id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.rds.id
}

resource "aws_vpc_security_group_ingress_rule" "rds_from_migration_bastion" {
  count                        = var.enable_migration_bastion ? 1 : 0
  security_group_id            = aws_security_group.rds.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.migration_bastion[0].id
}

resource "aws_instance" "migration_bastion" {
  count                       = var.enable_migration_bastion ? 1 : 0
  ami                         = data.aws_ssm_parameter.bastion_ami[0].value
  instance_type               = "t4g.nano"
  subnet_id                   = aws_subnet.public[0].id
  vpc_security_group_ids      = [aws_security_group.migration_bastion[0].id]
  iam_instance_profile        = aws_iam_instance_profile.migration_bastion[0].name
  associate_public_ip_address = true

  metadata_options {
    http_tokens = "required" # IMDSv2 only
  }

  root_block_device {
    encrypted   = true
    volume_size = 8
  }

  tags = { Name = "${local.name}-migration-bastion" }
}

output "migration_bastion_instance_id" {
  description = "Target for `aws ssm start-session` while moving a database in (null when the bastion is off)."
  value       = var.enable_migration_bastion ? aws_instance.migration_bastion[0].id : null
}

output "db_address" {
  description = "The database's private address, for the SSM port-forward during a migration."
  value       = aws_db_instance.main.address
}
