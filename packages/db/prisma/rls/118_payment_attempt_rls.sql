-- =============================================================================
-- 118: payment_attempt (finance stage 4) + the webhook inbox's processing state.
-- =============================================================================
-- payment_attempt: standard tenant RLS. No DELETE — an attempt records an
-- instruction given to a payment provider, and "I paid but it shows unpaid" is
-- answered from it.
--
-- gateway_event: 79 made it INSERT + tenant SELECT only, because the row is
-- immutable EVIDENCE of what a gateway sent. The inbox must also record what
-- became of each delivery — and the webhook runs with NO tenant GUC (it does
-- not know the tenant yet), so a plain UPDATE could only work by letting the
-- app role SEE every school's events. Instead the app role gets EXECUTE on two
-- narrow SECURITY DEFINER functions and nothing more:
--   gateway_event_receive  record a verified delivery and CLAIM it for
--                          processing, or report that it was already handled;
--   gateway_event_finish   record how processing ended.
-- Neither can touch the payload, the event type, the reference, the provider id
-- or when it arrived. No UPDATE grant, no widened SELECT.
-- Sentinel: payment_attempt_update (created LAST, after the functions).
-- =============================================================================

-- A delivery is CLAIMED when nobody has processed it: first arrival, a FAILED
-- one (the provider retrying, or an operator replaying), or one stuck in
-- PROCESSING for 10 minutes (its process died). A PROCESSED one, or one being
-- processed right now, is not claimed — the caller answers 2xx and does nothing.
CREATE OR REPLACE FUNCTION gateway_event_receive(
  p_gateway text, p_event_type text, p_reference text, p_school uuid,
  p_payload jsonb, p_provider_event_id text, p_payload_hash text
) RETURNS TABLE (event_id uuid, prior_status text, claimed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id uuid;
  v_status text;
  v_last timestamp;
BEGIN
  INSERT INTO "gateway_event" (id, "schoolId", gateway, "eventType", reference, payload,
                               "providerEventId", "payloadHash", status, "attemptCount", "lastAttemptAt")
  VALUES (gen_random_uuid(), p_school, p_gateway, p_event_type, p_reference, p_payload,
          p_provider_event_id, p_payload_hash, 'PROCESSING', 1, now())
  ON CONFLICT (gateway, "providerEventId") DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN
    RETURN QUERY SELECT v_id, NULL::text, true;
    RETURN;
  END IF;
  -- Seen before (only possible with a provider event id). Lock it, count the
  -- delivery, and claim it only if nobody has processed it.
  SELECT id, status, "lastAttemptAt" INTO v_id, v_status, v_last
    FROM "gateway_event" WHERE gateway = p_gateway AND "providerEventId" = p_provider_event_id
    FOR UPDATE;
  IF v_status = 'FAILED' OR v_status = 'RECEIVED'
     OR (v_status = 'PROCESSING' AND v_last < now() - interval '10 minutes') THEN
    UPDATE "gateway_event" SET status = 'PROCESSING', "attemptCount" = "attemptCount" + 1,
           "lastAttemptAt" = now(), "failureReason" = NULL
     WHERE id = v_id;
    RETURN QUERY SELECT v_id, v_status, true;
  ELSE
    UPDATE "gateway_event" SET "attemptCount" = "attemptCount" + 1 WHERE id = v_id;
    RETURN QUERY SELECT v_id, v_status, false;
  END IF;
END $$;

-- Replay by an operator: claim a FAILED (or stuck) event by id.
CREATE OR REPLACE FUNCTION gateway_event_claim(p_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n int;
BEGIN
  UPDATE "gateway_event" SET status = 'PROCESSING', "attemptCount" = "attemptCount" + 1,
         "lastAttemptAt" = now(), "failureReason" = NULL
   WHERE id = p_id AND (status = 'FAILED' OR status = 'RECEIVED'
                        OR (status = 'PROCESSING' AND "lastAttemptAt" < now() - interval '10 minutes'));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

CREATE OR REPLACE FUNCTION gateway_event_finish(p_id uuid, p_ok boolean, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE "gateway_event"
     SET status = CASE WHEN p_ok THEN 'PROCESSED' ELSE 'FAILED' END,
         "processedAt" = CASE WHEN p_ok THEN now() ELSE "processedAt" END,
         "failureReason" = CASE WHEN p_ok THEN NULL ELSE left(p_reason, 1000) END
   WHERE id = p_id AND status = 'PROCESSING';
END $$;

REVOKE ALL ON FUNCTION gateway_event_receive(text, text, text, uuid, jsonb, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION gateway_event_claim(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION gateway_event_finish(uuid, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gateway_event_receive(text, text, text, uuid, jsonb, text, text) TO major_user;
GRANT EXECUTE ON FUNCTION gateway_event_claim(uuid) TO major_user;
GRANT EXECUTE ON FUNCTION gateway_event_finish(uuid, boolean, text) TO major_user;

-- payment_attempt LAST: its final policy is the sentinel the entrypoint checks,
-- so a run that dies in the functions above is re-applied, not skipped.
ALTER TABLE "payment_attempt" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "payment_attempt" FORCE ROW LEVEL SECURITY;
CREATE POLICY payment_attempt_select ON "payment_attempt" FOR SELECT
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY payment_attempt_insert ON "payment_attempt" FOR INSERT
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
CREATE POLICY payment_attempt_update ON "payment_attempt" FOR UPDATE
  USING ("schoolId" = current_setting('app.current_school_id', true)::uuid)
  WITH CHECK ("schoolId" = current_setting('app.current_school_id', true)::uuid);
GRANT SELECT, INSERT, UPDATE ON "payment_attempt" TO major_user;
REVOKE DELETE, TRUNCATE ON "payment_attempt" FROM major_user;
