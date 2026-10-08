# =============================================================================
# CloudFront for lesson RECORDINGS — served from the edge, cached, never public
# =============================================================================
# A recording was streamed straight out of S3 through a presigned GET, so every
# pupil re-watching a 1 GB lesson paid S3's full internet egress and fetched it
# from one region. This distribution serves the `lms/` prefix from CloudFront's
# edge cache: one origin fetch per edge, every later viewer served from cache.
#
# PRIVATE end to end:
#   - the bucket is reached ONLY through an Origin Access Control (SigV4), and
#     the bucket policy admits THIS distribution, for `lms/*`, and nothing else;
#   - every viewer request needs a CloudFront SIGNED URL (trusted key group), so
#     a link expires exactly as the presigned S3 one did — the API signs only
#     after the same access check (`LmsContentService.playRecording`);
#   - the cache key ignores the signature query string, so one cached copy
#     serves every signed viewer of the same file.
# Range requests (seeking) are native to CloudFront.
#
# OFF unless `recordings_cdn_public_key_pem` is set — the API then keeps using
# presigned S3 URLs, and fails at BOOT if only half the CDN settings arrive.
# Default *.cloudfront.net domain: no certificate, and no clash with web routes.
# =============================================================================

locals {
  recordings_cdn = var.recordings_cdn_public_key_pem != "" ? 1 : 0
}

resource "aws_cloudfront_public_key" "recordings" {
  count       = local.recordings_cdn
  name        = "${local.name}-recordings"
  encoded_key = var.recordings_cdn_public_key_pem
  comment     = "Verifies the API's signed URLs for lesson recordings"
}

resource "aws_cloudfront_key_group" "recordings" {
  count = local.recordings_cdn
  name  = "${local.name}-recordings"
  items = [aws_cloudfront_public_key.recordings[0].id]
}

resource "aws_cloudfront_origin_access_control" "documents" {
  count                             = local.recordings_cdn
  name                              = "${local.name}-documents"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

data "aws_cloudfront_cache_policy" "optimized" {
  name = "Managed-CachingOptimized"
}

data "aws_cloudfront_response_headers_policy" "security" {
  name = "Managed-SecurityHeadersPolicy"
}

resource "aws_cloudfront_distribution" "recordings" {
  count           = local.recordings_cdn
  enabled         = true
  is_ipv6_enabled = true
  comment         = "${local.name} lesson recordings (signed URLs only)"
  price_class     = "PriceClass_100"

  origin {
    domain_name              = aws_s3_bucket.documents.bucket_regional_domain_name
    origin_id                = "documents"
    origin_access_control_id = aws_cloudfront_origin_access_control.documents[0].id
  }

  # ONLY recordings. Everything else in the bucket stays on presigned S3 URLs.
  ordered_cache_behavior {
    path_pattern               = "lms/*"
    target_origin_id           = "documents"
    viewer_protocol_policy     = "https-only"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    trusted_key_groups         = [aws_cloudfront_key_group.recordings[0].id]
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = data.aws_cloudfront_response_headers_policy.security.id
    compress                   = false
  }

  # The default behaviour must exist; it also demands a signature, and the API
  # signs nothing outside `lms/`, so nothing else is reachable through here.
  default_cache_behavior {
    target_origin_id           = "documents"
    viewer_protocol_policy     = "https-only"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    trusted_key_groups         = [aws_cloudfront_key_group.recordings[0].id]
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = data.aws_cloudfront_response_headers_policy.security.id
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }
}

# The bucket admits THIS distribution, for recordings only.
resource "aws_s3_bucket_policy" "documents" {
  count  = local.recordings_cdn
  bucket = aws_s3_bucket.documents.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "CloudFrontReadsRecordings"
      Effect    = "Allow"
      Principal = { Service = "cloudfront.amazonaws.com" }
      Action    = "s3:GetObject"
      Resource  = "${aws_s3_bucket.documents.arn}/lms/*"
      Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.recordings[0].arn } }
    }]
  })
}

# The objects are SSE-KMS with the vault key, so CloudFront must be allowed to
# decrypt — for this distribution only. The account-root statement is the
# default policy restated: replacing a key policy without it locks the key.
resource "aws_kms_key_policy" "documents" {
  count  = local.recordings_cdn
  key_id = aws_kms_key.documents.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AccountAdministers"
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root" }
        Action    = "kms:*"
        Resource  = "*"
      },
      {
        Sid       = "CloudFrontDecryptsRecordings"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = ["kms:Decrypt"]
        Resource  = "*"
        Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.recordings[0].arn } }
      },
    ]
  })
}

# --- Clearing a deliberately removed recording from the edge -----------------
# The API calls CreateInvalidation when a teacher removes or replaces a
# recording (cdn-purge.ts): without it the edge keeps a copy for up to the cache
# TTL, reachable by a signed link issued before the removal (3 hours at most).
# Scoped to THIS distribution and to creating invalidations only — the API can
# neither read nor change the distribution's configuration. Retention purges do
# not call it (a routine expiry is not worth an invalidation).
data "aws_iam_policy_document" "api_cdn_purge" {
  count = local.recordings_cdn
  statement {
    sid       = "PurgeRemovedRecordings"
    actions   = ["cloudfront:CreateInvalidation"]
    resources = [aws_cloudfront_distribution.recordings[0].arn]
  }
}

resource "aws_iam_role_policy" "api_cdn_purge" {
  count  = local.recordings_cdn
  name   = "recordings-cdn-purge"
  role   = aws_iam_role.api_task.id
  policy = data.aws_iam_policy_document.api_cdn_purge[0].json
}
