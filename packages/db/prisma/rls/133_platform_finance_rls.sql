-- ============================================================================
-- 133: platform_cost_config / platform_finance_month(_state) — the platform's
-- own cost and margin figures. DENY-ALL for the app role.
-- ============================================================================
-- Same family as agent_commission (rls/72) and school_group (rls/74): RLS
-- enabled, NO grant and no permissive policy, so the least-privilege role
-- cannot read them even inside a school's own tenant context. What a school
-- costs the platform to serve, and what the platform pays its suppliers, are
-- the company's figures and no tenant's; they are read and written only by the
-- privileged client on the worker (/operator/finance, owner-only).
-- Sentinel: platform_finance_marker — matches nothing, grants nothing.
-- ============================================================================

ALTER TABLE "platform_cost_config" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "platform_cost_config" FORCE ROW LEVEL SECURITY;
ALTER TABLE "platform_finance_month_state" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "platform_finance_month_state" FORCE ROW LEVEL SECURITY;
ALTER TABLE "platform_finance_month" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "platform_finance_month" FORCE ROW LEVEL SECURITY;

-- Entrypoint idempotency sentinel only.
CREATE POLICY platform_finance_marker ON "platform_finance_month" FOR SELECT USING (false);
