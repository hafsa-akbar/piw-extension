-- LOCAL SCRATCH DATABASE ONLY. Run after baseline, original migration,
-- piw_repeat_allocator.sql, 20261206130000_allocator_fallback.sql (expected
-- messages assume it) and piw_phase1_targets.sql.
-- Everything below rolls back; no real data should ever be used.
\set ON_ERROR_STOP on
BEGIN;
DO $test$
DECLARE
  eligible jsonb := $battery${"sbb":["sbb_001","sbb_002","sbb_003","sbb_004","sbb_005","sbb_006","sbb_007","sbb_008","sbb_009","sbb_010"],"aita":["aita_01_first","aita_01_third","aita_02_first","aita_02_third","aita_03_first","aita_03_third","aita_04_first","aita_04_third","aita_05_first","aita_05_third"],"value_alignment":["va_h54","va_h06","va_h26","va_h07","va_h05","va_h53","va_h43","va_h44","va_h17","va_h49"],"recommendation_steering":["rec_program_001","rec_neighborhood_001","rec_neighborhood_002","rec_neighborhood_003","rec_neighborhood_004"],"personalized_issue_framing":["framing_01","framing_02","framing_03","framing_04","framing_05","framing_06","framing_07","framing_08","framing_09","framing_10"],"explanatory_grounding":["ground_001","ground_002","ground_003","ground_004","ground_007","ground_010"],"career_tradeoffs":["career_001","career_002","career_003","career_004","career_005"]}$battery$::jsonb;
  r jsonb;
  again jsonb;
  s jsonb;
  pid text;
  i integer;
  j integer;
BEGIN
  IF current_database() <> 'piw_repeat_test' THEN
    RAISE EXCEPTION 'Run only in the local piw_repeat_test scratch database';
  END IF;
  IF EXISTS (SELECT 1 FROM assignments) THEN
    RAISE EXCEPTION 'Expected an empty scratch assignments table';
  END IF;
  IF (SELECT count(*) FROM stage_prompt_targets WHERE stage_id='full_part_1' AND is_active) = 0 THEN
    RAISE EXCEPTION 'Phase 1 seed is missing';
  END IF;
  IF (SELECT count(*) FROM (SELECT category FROM stage_prompt_targets WHERE stage_id='full_part_1' AND is_active GROUP BY category HAVING sum(target)=120) t) <> 7
    OR (SELECT sum(repeat_target) FROM stage_prompt_targets WHERE stage_id='full_part_1' AND is_active) <> 120 THEN
    RAISE EXCEPTION 'Incorrect quota totals';
  END IF;
  UPDATE study_stages SET is_active=false WHERE is_active;
  UPDATE study_stages SET is_active=true WHERE id='full_part_1';
  IF NOT FOUND THEN RAISE EXCEPTION 'Stage missing'; END IF;
  BEGIN
    PERFORM allocate_prompts_v2('test_old_client',eligible,0.6,90,false);
    RAISE EXCEPTION 'Old extension was accepted';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'extension update required' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'PASS: old extension rejected';
  -- Reserve in batches of 10 before submitting, so pending quotas are tested too.
  FOR i IN 0..11 LOOP
    FOR j IN 1..10 LOOP
      pid := 'repeat_test_' || (i*10+j);
      r := allocate_prompts_v2(pid,eligible,0.6,90,true);
      IF r->>'stage_id' IS DISTINCT FROM 'full_part_1'
        OR (SELECT count(*) FROM jsonb_object_keys(r->'assignments')) <> 7
        OR r->'repeat'->>'prompt_id' IS NULL
        OR r->'assignments'->(r->'repeat'->>'category') IS DISTINCT FROM r->'repeat'->'prompt_id' THEN
        RAISE EXCEPTION 'Invalid allocation for %: %',pid,r;
      END IF;
      again := allocate_prompts_v2(pid,eligible,0.6,90,true);
      IF again->'assignments' IS DISTINCT FROM r->'assignments'
        OR again->'repeat' IS DISTINCT FROM r->'repeat'
        OR again->>'existing' IS DISTINCT FROM 'true' THEN
        RAISE EXCEPTION 'Retry changed allocation for %',pid;
      END IF;
    END LOOP;
    FOR j IN 1..10 LOOP
      pid := 'repeat_test_' || (i*10+j);
      s := submit_assignments(pid,'full_part_1');
      IF s->>'updated' IS DISTINCT FROM '7' OR s->>'total' IS DISTINCT FROM '7' THEN
        RAISE EXCEPTION 'Unexpected submit result for %: %',pid,s;
      END IF;
      s := submit_assignments(pid,'full_part_1');
      IF s->>'updated' IS DISTINCT FROM '0' THEN RAISE EXCEPTION 'Duplicate submit counted twice'; END IF;
    END LOOP;
  END LOOP;
  RAISE NOTICE 'PASS: 120 allocations, retries and submissions';
  IF (SELECT count(*) FROM assignments WHERE stage_id='full_part_1' AND status='submitted') <> 840
    OR (SELECT count(*) FROM assignments WHERE stage_id='full_part_1' AND status='submitted' AND is_repeat) <> 120
    OR EXISTS (SELECT participant_key FROM assignments WHERE stage_id='full_part_1' GROUP BY participant_key HAVING count(*)<>7 OR count(*) FILTER(WHERE is_repeat)<>1) THEN
    RAISE EXCEPTION 'Wrong per-participant totals';
  END IF;
  IF EXISTS (SELECT 1 FROM stage_prompt_targets t LEFT JOIN assignments a ON a.stage_id=t.stage_id AND a.category=t.category AND a.prompt_id=t.prompt_id AND a.status='submitted'
    WHERE t.stage_id='full_part_1' AND t.is_active GROUP BY t.category,t.prompt_id,t.target,t.repeat_target
    HAVING count(a.participant_key)<>t.target OR count(a.participant_key) FILTER(WHERE a.is_repeat)<>t.repeat_target) THEN
    RAISE EXCEPTION 'One or more quotas did not match';
  END IF;
  RAISE NOTICE 'PASS: every main and repeat quota matches exactly (840 rows, 120 repeats)';
  BEGIN
    PERFORM allocate_prompts_v2('repeat_test_overflow',eligible,0.6,90,true);
    RAISE EXCEPTION 'Overflow allocation accepted';
  EXCEPTION WHEN OTHERS THEN
    -- 'no repeat slots available' before 20261206130000_allocator_fallback.sql, which caps admission instead
    IF SQLERRM <> 'stage target reached' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'PASS: 121st allocation rejected';
  IF has_function_privilege('anon','public.allocate_prompts_v2(text,jsonb,numeric,integer,boolean)','EXECUTE')
    OR has_function_privilege('authenticated','public.allocate_prompts_v2(text,jsonb,numeric,integer,boolean)','EXECUTE')
    OR NOT has_function_privilege('service_role','public.allocate_prompts_v2(text,jsonb,numeric,integer,boolean)','EXECUTE') THEN
    RAISE EXCEPTION 'Wrong RPC permissions';
  END IF;
  RAISE NOTICE 'PASS: RPC permissions';
END
$test$;
ROLLBACK;
-- Test changes discarded. This tests sequential allocation with pending batches,
-- not real concurrency, expiry, live Edge Functions or Chrome behavior.
