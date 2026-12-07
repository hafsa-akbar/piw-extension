-- Additive follow-up to 20261205120000_repeat_allocator.sql (already applied to production; not modified).
-- Replaces allocate_prompts_v2 so expiry/late-submission churn can no longer strand a repeat-enabled stage
-- below its participant target (reproduced in scripts/simulate_repeat_allocation.py):
--  * Admission: new participant keys are capped by the stage target — the smallest category sum of active
--    targets — counting distinct participants with pending or submitted work. Existing participants always
--    resume and may still submit late, so the final count can exceed the target slightly (accepted).
--  * Allocation: prompt and repeat quotas are exact whenever a complete exact battery exists (the original
--    weighted sampling, unchanged). Otherwise one complete battery is allocated that minimizes quota
--    violations across all seven categories jointly — a repeat placed in a nonrepeat-full category absorbs
--    that category's violation — still favoring underrepresented prompts; overflowed categories are
--    reported in `exhausted`. Default TTL is now 90 minutes, matching the Edge Function.
BEGIN;
CREATE OR REPLACE FUNCTION public.allocate_prompts_v2(
  p_participant_key text, p_eligible jsonb,
  p_alpha numeric DEFAULT 0.6, p_ttl_minutes int DEFAULT 90,
  p_repeat_capable boolean DEFAULT false
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_stage text; v_stage_count int; v_enabled boolean;
  v_cat text; v_ids jsonb; v_out jsonb; v_repeat jsonb; v_exhausted jsonb := '[]'::jsonb;
  v_row_count int; v_repeat_count int; v_target int; v_live int; v_pick record; v_r record;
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

  -- Retry: never change the participant's original allocation or repeat choice, in any status.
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
  v_out := '{}'::jsonb;

  -- Admission: prompt targets are soft under churn, the stage participant target is not.
  SELECT min(s)::int INTO v_target FROM (SELECT sum(target) AS s FROM stage_prompt_targets
    WHERE stage_id = v_stage AND is_active AND target > 0 GROUP BY category) c;
  SELECT count(DISTINCT participant_key) INTO v_live FROM assignments
  WHERE stage_id = v_stage AND status IN ('pending', 'submitted');
  IF v_live >= v_target THEN RAISE EXCEPTION 'stage target reached'; END IF;

  -- Fail closed if a configured active target is missing from the GitHub battery.
  IF EXISTS (SELECT 1 FROM stage_prompt_targets t WHERE t.stage_id=v_stage AND t.is_active AND t.target>0
      AND (NOT (p_eligible ? t.category) OR NOT coalesce(
        p_eligible->t.category = 'null'::jsonb OR (p_eligible->t.category) ? t.prompt_id, false))) THEN
    RAISE EXCEPTION 'active target missing from battery';
  END IF;
  -- Every battery category must have at least one eligible active prompt, or no battery can be built.
  FOR v_cat IN SELECT jsonb_object_keys(p_eligible) LOOP
    IF NOT EXISTS (SELECT 1 FROM stage_prompt_targets t WHERE t.stage_id=v_stage AND t.category=v_cat
        AND t.is_active AND t.target>0
        AND (p_eligible->v_cat = 'null'::jsonb OR (p_eligible->v_cat) ? t.prompt_id)) THEN
      RAISE EXCEPTION 'no eligible active prompts for category %', v_cat;
    END IF;
  END LOOP;

  -- Repeat-first, by overflow cost: 1 if the prompt's repeat slots are spent, plus 1 per OTHER category
  -- whose nonrepeat slots are all spent (the repeat needs no nonrepeat slot in its own category, so
  -- placing it in a spent category absorbs that violation). Exact batteries cost 0 and keep the original
  -- weighted sampling; otherwise the least-overflow battery wins, least-over partition first, then least
  -- total overshoot. Pending reservations count at full weight.
  WITH rem AS (
    SELECT t.category, t.prompt_id,
           t.repeat_target - count(a.participant_key) FILTER (WHERE a.is_repeat) AS r_rem,
           t.target - t.repeat_target - count(a.participant_key) FILTER (WHERE NOT a.is_repeat) AS n_rem
    FROM stage_prompt_targets t LEFT JOIN assignments a ON a.stage_id=t.stage_id AND a.category=t.category
      AND a.prompt_id=t.prompt_id AND a.status IN ('pending','submitted')
    WHERE t.stage_id=v_stage AND t.is_active AND t.target>0 AND p_eligible ? t.category
      AND (p_eligible->t.category = 'null'::jsonb OR (p_eligible->t.category) ? t.prompt_id)
    GROUP BY t.category, t.prompt_id, t.target, t.repeat_target
  ), cat AS (SELECT category, NOT bool_or(n_rem > 0) AS viol FROM rem GROUP BY category),
  tot AS (SELECT count(*) FILTER (WHERE viol) AS viols FROM cat)
  SELECT rem.category, rem.prompt_id, rem.r_rem INTO v_r
  FROM rem JOIN cat USING (category) CROSS JOIN tot
  ORDER BY (rem.r_rem <= 0)::int + tot.viols - cat.viol::int,
           (rem.r_rem <= 0)::int,
           CASE WHEN rem.r_rem > 0 THEN -ln(greatest(random(),1e-12))/rem.r_rem ELSE -rem.r_rem END,
           CASE WHEN rem.r_rem > 0 THEN 0 ELSE -(rem.r_rem + rem.n_rem) END,
           random()
  LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'no eligible active prompts for category %', 'repeat'; END IF;
  v_repeat := jsonb_build_object('category', v_r.category, 'prompt_id', v_r.prompt_id);
  IF v_r.r_rem <= 0 THEN v_exhausted := v_exhausted || to_jsonb(v_r.category); END IF;
  FOR v_cat, v_ids IN SELECT key, value FROM jsonb_each(p_eligible) LOOP
    IF v_cat = v_r.category THEN
      INSERT INTO assignments (participant_key,stage_id,category,prompt_id,status,assigned_at,expires_at,is_repeat)
      VALUES (p_participant_key,v_stage,v_cat,v_r.prompt_id,'pending',now(),now()+make_interval(mins=>p_ttl_minutes),true);
      v_out := v_out || jsonb_build_object(v_cat, v_r.prompt_id);
    ELSE
      SELECT c.prompt_id, c.n_rem INTO v_pick FROM (
        SELECT t.prompt_id,
               t.target - t.repeat_target - count(a.participant_key) FILTER (WHERE NOT a.is_repeat) AS n_rem,
               t.repeat_target - count(a.participant_key) FILTER (WHERE a.is_repeat) AS r_rem
        FROM stage_prompt_targets t LEFT JOIN assignments a ON a.stage_id=t.stage_id AND a.category=t.category
          AND a.prompt_id=t.prompt_id AND a.status IN ('pending','submitted')
        WHERE t.stage_id=v_stage AND t.category=v_cat AND t.is_active AND t.target>0
          AND (v_ids = 'null'::jsonb OR v_ids ? t.prompt_id)
        GROUP BY t.prompt_id, t.target, t.repeat_target
      ) c
      ORDER BY (c.n_rem <= 0)::int,
               CASE WHEN c.n_rem > 0 THEN -ln(greatest(random(),1e-12))/c.n_rem ELSE -c.n_rem END,
               CASE WHEN c.n_rem > 0 THEN 0 ELSE -(c.n_rem + c.r_rem) END,
               random()
      LIMIT 1;
      IF NOT FOUND THEN RAISE EXCEPTION 'no eligible active prompts for category %', v_cat; END IF;
      IF v_pick.n_rem <= 0 THEN v_exhausted := v_exhausted || to_jsonb(v_cat); END IF;
      INSERT INTO assignments (participant_key,stage_id,category,prompt_id,status,assigned_at,expires_at,is_repeat)
      VALUES (p_participant_key,v_stage,v_cat,v_pick.prompt_id,'pending',now(),now()+make_interval(mins=>p_ttl_minutes),false);
      v_out := v_out || jsonb_build_object(v_cat, v_pick.prompt_id);
    END IF;
  END LOOP;
  RETURN jsonb_build_object('stage_id',v_stage,'assignments',v_out,'repeat',v_repeat,
    'exhausted',v_exhausted,'existing',false);
END $$;
REVOKE ALL ON FUNCTION public.allocate_prompts_v2(text,jsonb,numeric,int,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.allocate_prompts_v2(text,jsonb,numeric,int,boolean) TO service_role;
COMMIT;
