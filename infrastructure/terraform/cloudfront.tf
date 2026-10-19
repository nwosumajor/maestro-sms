# =============================================================================
# CloudFront — the public front door. Terminates the user-facing TLS with the
# us-east-1 ACM cert, applies the WAF web ACL, and forwards to the ALB over
# HTTPS carrying the shared X-Origin-Verify secret so the ALB rejects any
# request that did not pass through CloudFront/WAF.
# =============================================================================

resource "aws_cloudfront_distribution" "main" {
  enabled         = true
  is_ipv6_enabled = true
  comment         = local.name
  aliases         = [var.domain_name]
  web_acl_id      = aws_wafv2_web_acl.main.arn
  price_class     = "PriceClass_100"

  origin {
    domain_name = aws_lb.main.dns_name
    origin_id   = "alb"

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }

    custom_header {
      name  = "X-Origin-Verify"
      value = random_password.cloudfront_secret.result
    }
  }

  # THE ONLY THINGS CACHED AT THE EDGE: build output whose NAME is a hash of its
  # bytes, so a new deploy is a new URL and nothing cached can go stale.
  #   /_next/static/*  Next's JS/CSS chunks (the origin already sends immutable)
  #   /_img/*          pre-built images (`pnpm --filter @sms/web build:images`)
  # Before this, every visitor's every chunk and photo was served by a web task.
  #
  # Why this cannot cache somebody's data: Managed-CachingOptimized forwards NO
  # cookies, NO query string and NO viewer headers, and no origin request policy
  # is attached — so even a mistyped URL under these prefixes reaches the origin
  # ANONYMOUSLY and cannot render anything personal. The web middleware is
  # excluded from both prefixes, so no Set-Cookie rides a cached response.
  # GET/HEAD only. `a-tenants-data-is-not-a-cache-entry.spec.ts` pins all of it,
  # and fails if a third path is added without being argued the same way.
  ordered_cache_behavior {
    path_pattern           = "/_next/static/*"
    target_origin_id       = "alb"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id        = data.aws_cloudfront_cache_policy.optimized.id
    compress               = true
  }

  ordered_cache_behavior {
    path_pattern           = "/_img/*"
    target_origin_id       = "alb"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id        = data.aws_cloudfront_cache_policy.optimized.id
    # WebP is already compressed; recompressing costs CPU for nothing.
    compress = false
  }

  default_cache_behavior {
    target_origin_id       = "alb"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods         = ["GET", "HEAD"]

    # Managed policies: CachingDisabled + AllViewerExceptHostHeader. The app is
    # dynamic/auth'd; for everything except the two hashed-asset paths above,
    # CloudFront is for TLS, WAF and edge, not caching.
    #
    # Live game WebSockets (/ws/*) ride THIS behavior: CloudFront supports WS
    # natively, and AllViewerExceptHostHeader forwards the Upgrade/Connection/
    # Sec-WebSocket-* headers to the ALB (which routes /ws/* to the API target
    # group — see alb.tf). No separate behavior is needed; do NOT switch this to a
    # caching policy that strips those headers or WS upgrades will break.
    cache_policy_id          = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.main.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

data "aws_cloudfront_origin_request_policy" "all_viewer_except_host" {
  name = "Managed-AllViewerExceptHostHeader"
}
