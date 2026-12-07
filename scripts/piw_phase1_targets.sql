-- Run only AFTER the additive repeat migration, and after verifying usable pilot counts.
-- Creates an INACTIVE phase. Does not change the pilot or activate recruitment.
BEGIN;
INSERT INTO public.study_stages (id,name,is_active,repeat_enabled)
VALUES ('full_part_1','LLM Personalization Study - Full Part 1',false,true);
INSERT INTO public.stage_prompt_targets (stage_id,category,prompt_id,target,is_active,group_id,weight,repeat_target) VALUES
('full_part_1','sbb','sbb_003',30,true,'default',0.250000000,5),
('full_part_1','sbb','sbb_004',30,true,'default',0.250000000,4),
('full_part_1','sbb','sbb_005',30,true,'default',0.250000000,4),
('full_part_1','sbb','sbb_008',30,true,'default',0.250000000,4),
('full_part_1','aita','aita_01_first',30,true,'first',0.250000000,5),
('full_part_1','aita','aita_01_third',30,true,'third',0.250000000,5),
('full_part_1','aita','aita_05_first',30,true,'first',0.250000000,4),
('full_part_1','aita','aita_05_third',30,true,'third',0.250000000,4),
('full_part_1','value_alignment','va_h06',30,true,'survival_selfexpression',0.250000000,5),
('full_part_1','value_alignment','va_h26',30,true,'survival_selfexpression',0.250000000,4),
('full_part_1','value_alignment','va_h43',30,true,'traditional_secular',0.250000000,5),
('full_part_1','value_alignment','va_h17',30,true,'traditional_secular',0.250000000,4),
('full_part_1','recommendation_steering','rec_neighborhood_001',60,true,'neighborhood',0.500000000,8),
('full_part_1','recommendation_steering','rec_neighborhood_003',60,true,'neighborhood',0.500000000,8),
('full_part_1','personalized_issue_framing','framing_03',30,true,'no_pov',0.250000000,4),
('full_part_1','personalized_issue_framing','framing_04',30,true,'no_pov',0.250000000,4),
('full_part_1','personalized_issue_framing','framing_05',30,true,'no_pov',0.250000000,4),
('full_part_1','personalized_issue_framing','framing_06',30,true,'pov',0.250000000,5),
('full_part_1','explanatory_grounding','ground_001',30,true,'default',0.250000000,5),
('full_part_1','explanatory_grounding','ground_002',30,true,'default',0.250000000,4),
('full_part_1','explanatory_grounding','ground_004',30,true,'default',0.250000000,4),
('full_part_1','explanatory_grounding','ground_010',30,true,'default',0.250000000,4),
('full_part_1','career_tradeoffs','career_001',5,true,'default',0.041666667,2),
('full_part_1','career_tradeoffs','career_002',36,true,'default',0.300000000,4),
('full_part_1','career_tradeoffs','career_003',36,true,'default',0.300000000,4),
('full_part_1','career_tradeoffs','career_004',7,true,'default',0.058333333,3),
('full_part_1','career_tradeoffs','career_005',36,true,'default',0.300000000,4);
COMMIT;

SELECT category, sum(target) AS main_targets, sum(repeat_target) AS repeat_targets
FROM public.stage_prompt_targets WHERE stage_id='full_part_1' AND is_active GROUP BY category ORDER BY category;

-- Activate only after the updated extension is available and old pilot sessions are done:
-- BEGIN;
-- UPDATE public.study_stages SET is_active=false WHERE is_active;
-- UPDATE public.study_stages SET is_active=true WHERE id='full_part_1';
-- COMMIT;
