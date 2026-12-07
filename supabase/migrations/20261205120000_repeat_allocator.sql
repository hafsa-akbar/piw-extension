-- Proposed additive migration; test on scratch Postgres/Supabase before production.
-- Keep the existing allocate_prompts and submit_assignments functions intact.
BEGIN;
ALTER TABLE public.study_stages ADD COLUMN IF NOT EXISTS repeat_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE public.stage_prompt_targets ADD COLUMN IF NOT EXISTS repeat_target integer NOT NULL DEFAULT 0
  CHECK (repeat_target >= 0 AND repeat_target <= target);
ALTER TABLE public.assignments ADD COLUMN IF NOT EXISTS is_repeat boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS assignments_one_repeat_per_participant_stage
  ON public.assignments (participant_key, stage_id) WHERE is_repeat;

CREATE OR REPLACE FUNCTION public.allocate_prompts_v2(
  p_participant_key text, p_eligible jsonb,
  p_alpha numeric DEFAULT 0.6, p_ttl_minutes int DEFAULT 70,
  p_repeat_capable boolean DEFAULT false
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_stage text; v_stage_count int; v_enabled boolean;
  v_cat text; v_ids jsonb; v_out jsonb; v_repeat jsonb;
  v_row_count int; v_repeat_count int; v_pick record; v_r record;
BEGIN
  IF p_participant_key IS NULL OR p_participant_key !~ '^[A-Za-z0-9_-]{1,64}$' THEN
    RAISE EXCEPTION 'invalid participant_key';
  END IF;
  SELECT count(*), min(id) INTO v_stage_count, v_stage FROM study_stages WHERE is_active;
  IF v_stage_count <> 1 THEN RAISE EXCEPTION '% active stages (need exactly 1)', v_stage_count; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('piw_allocate_' || v_stage));
  SELECT repeat_enabled INTO v_enabled FROM study_stages WHERE id = v_stage AND is_active;
  IF NOT FOUND THEN RAISE EXCEPTION 'active stage changed; retry'; END IF;
  IF NOT v_enabled THEN
    RETURN allocate_prompts(p_participant_key, p_eligible, p_alpha, p_ttl_minutes);
  END IF;
  IF NOT p_repeat_capable THEN RAISE EXCEPTION 'extension update required'; END IF;
  IF jsonb_typeof(p_eligible) IS DISTINCT FROM 'object' OR
     (SELECT count(*) FROM jsonb_object_keys(p_eligible)) <> 7 THEN
    RAISE EXCEPTION 'expected seven battery categories';
  END IF;
  UPDATE assignments SET status = 'expired'
  WHERE stage_id = v_stage AND status = 'pending' AND expires_at < now();

  -- Retry: never change the participant's original allocation or repeat choice.
  SELECT count(*), count(*) FILTER (WHERE is_repeat), jsonb_object_agg(category, prompt_id)
    INTO v_row_count, v_repeat_count, v_out
  FROM assignments WHERE participant_key = p_participant_key AND stage_id = v_stage;
  IF v_row_count > 0 THEN
    IF v_row_count <> 7 OR v_repeat_count <> 1 THEN RAISE EXCEPTION 'incomplete existing allocation'; END IF;
    SELECT jsonb_build_object('category', category, 'prompt_id', prompt_id) INTO v_repeat
    FROM assignments WHERE participant_key = p_participant_key AND stage_id = v_stage AND is_repeat;
    RETURN jsonb_build_object('stage_id', v_stage, 'assignments', v_out, 'repeat', v_repeat,
      'exhausted', '[]'::jsonb, 'existing', true);
  END IF;

  -- Fail closed if a configured active target is missing from the GitHub battery.
  IF EXISTS (SELECT 1 FROM stage_prompt_targets t WHERE t.stage_id=v_stage AND t.is_active AND t.target>0
      AND (NOT (p_eligible ? t.category) OR NOT coalesce(
        p_eligible->t.category = 'null'::jsonb OR (p_eligible->t.category) ? t.prompt_id, false))) THEN
    RAISE EXCEPTION 'active target missing from battery';
  END IF;

  -- Repeat-first. Each prompt's regular target is partitioned into repeat and nonrepeat slots.
  -- Count all pending reservations at full weight (unlike legacy alpha=0.6).
  SELECT c.category, c.prompt_id INTO v_r FROM (
    SELECT t.category, t.prompt_id, t.repeat_target - count(a.participant_key) AS remaining
    FROM stage_prompt_targets t LEFT JOIN assignments a
      ON a.stage_id=t.stage_id AND a.category=t.category AND a.prompt_id=t.prompt_id
      AND a.is_repeat AND a.status IN ('pending','submitted')
    WHERE t.stage_id=v_stage AND t.is_active AND t.target>0 AND p_eligible ? t.category
      AND (p_eligible->t.category = 'null'::jsonb OR (p_eligible->t.category) ? t.prompt_id)
    GROUP BY t.category,t.prompt_id,t.repeat_target
  ) c WHERE c.remaining>0
  ORDER BY -ln(greatest(random(),1e-12))/c.remaining LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'no repeat slots available'; END IF;
  v_out := '{}'::jsonb;
  v_repeat := jsonb_build_object('category', v_r.category, 'prompt_id', v_r.prompt_id);
  FOR v_cat,v_ids IN SELECT key,value FROM jsonb_each(p_eligible) LOOP
    IF v_cat = v_r.category THEN
      INSERT INTO assignments (participant_key,stage_id,category,prompt_id,status,assigned_at,expires_at,is_repeat)
      VALUES (p_participant_key,v_stage,v_cat,v_r.prompt_id,'pending',now(),now()+make_interval(mins=>p_ttl_minutes),true);
      v_out := v_out || jsonb_build_object(v_cat,v_r.prompt_id);
    ELSE
      SELECT c.prompt_id INTO v_pick FROM (
        SELECT t.prompt_id, t.target-t.repeat_target-count(a.participant_key) AS remaining
        FROM stage_prompt_targets t LEFT JOIN assignments a
          ON a.stage_id=t.stage_id AND a.category=t.category AND a.prompt_id=t.prompt_id
          AND NOT a.is_repeat AND a.status IN ('pending','submitted')
        WHERE t.stage_id=v_stage AND t.category=v_cat AND t.is_active AND t.target>0
          AND (v_ids='null'::jsonb OR v_ids ? t.prompt_id)
        GROUP BY t.prompt_id,t.target,t.repeat_target
      ) c WHERE c.remaining>0
      ORDER BY -ln(greatest(random(),1e-12))/c.remaining LIMIT 1;
      IF NOT FOUND THEN RAISE EXCEPTION 'no nonrepeat slots available for category %',v_cat; END IF;
      INSERT INTO assignments (participant_key,stage_id,category,prompt_id,status,assigned_at,expires_at,is_repeat)
      VALUES (p_participant_key,v_stage,v_cat,v_pick.prompt_id,'pending',now(),now()+make_interval(mins=>p_ttl_minutes),false);
      v_out := v_out || jsonb_build_object(v_cat,v_pick.prompt_id);
    END IF;
  END LOOP;
  RETURN jsonb_build_object('stage_id',v_stage,'assignments',v_out,'repeat',v_repeat,
    'exhausted','[]'::jsonb,'existing',false);
END $$;
REVOKE ALL ON FUNCTION public.allocate_prompts_v2(text,jsonb,numeric,int,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.allocate_prompts_v2(text,jsonb,numeric,int,boolean) TO service_role;
COMMIT;
-- Existing submit_assignments still marks all seven rows (including the repeat-marked row) submitted.
-- As in the legacy allocator, late submissions after expiry may create overshoot; monitor and adjust next wave.
