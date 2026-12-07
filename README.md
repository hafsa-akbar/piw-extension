# PIW Study Helper

Chrome extension for the MIT study **LLM Personalization in the Wild**. It opens in the side panel next to ChatGPT, guides
participants through the study, inserts each prompt, and saves ChatGPT's responses to a file they upload to the survey.
It only works on chatgpt.com; responses stay in the browser until the participant uploads them — only a random participant
key and assigned prompt IDs reach the study's allocation server ([privacy policy](PRIVACY.md)).

## Try it locally

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select this folder.
3. Click the extension icon next to a chatgpt.com tab.

## Prompts

The prompts are not in the extension. Each participant gets one prompt from each dataset listed in `battery.json` in
[llm-personalization-ecological-validity](https://github.com/hafsa-akbar/llm-personalization-ecological-validity).
An entry can also limit a dataset to some of its prompts, e.g. `{"moral_judgment": ["aita_001", "aita_004"]}`.
ChatGPT is sent `prompt_short` if the CSV has it, else `prompt`. A CSV with a `participant_prompt` column (like
`value_alignment.csv`: a question, options `A.`–`D.`, then "Which response do you prefer?") also asks the participant
to pick one option before that prompt's unpersonalized chat; `code_1`…`code_4` are saved with the pick.
Edit that repo to change prompts; no new extension version needed.

## Prompt allocation

Which prompt a participant gets per dataset is decided centrally so coverage stays balanced across participants: consent
calls the `allocate` Supabase Edge Function with a generated participant key (a UUID kept in the browser; no Prolific ID
is collected — participants are matched through Qualtrics' own `PROLIFIC_PID` embedded data), and the final download calls
`submit`.
Supabase stores only prompt IDs, quotas and assignment status (`supabase/`); prompt text and ChatGPT responses never pass
through it. "Start over" wipes the key, so a restarted participant counts as new — the abandoned assignment expires on
its own.

- **Eligibility**: `battery.json` (GitHub) says which prompts *can* run; `stage_prompt_targets.is_active` (Supabase) gates
  recruitment. A prompt is assigned only when both allow it — turning it off in either place stops new assignments without
  touching history. Counts live only in `assignments` and never reset, including across battery changes.
- **Balancing**: each prompt has an integer `target`; prompts are picked with probability ∝
  `max(0, target − submitted − α·pending)` (α = 0.6, env `PIW_ALPHA`). `weight`/`group_id` are bookkeeping for choosing
  targets (e.g. shares 50/12.5/12.5/12.5/12.5 → targets 60/15/15/15/15); the allocator balances on targets alone.
- **Lifecycle**: assignments stay `pending` for 90 min (env `PIW_TTL_MINUTES`), lazily `expired` afterwards; a returning
  participant always gets their original assignment back, never a reroll; downloading flips `pending`/`expired` to
  `submitted` (idempotent — repeated downloads can't double-count, and late submissions after expiry still count).
- **Exhaustion**: a category past all its targets still assigns (the least-over-target prompt) and is flagged in the
  response's `exhausted` list — explicit overflow, never a silent uniform fallback.

## Repeated prompt

On repeat-enabled stages (`study_stages.repeat_enabled`), the allocator picks exactly one of the seven assigned
prompts (`repeat` in the `allocate` response; quotas via `stage_prompt_targets.repeat_target`) and the extension asks
it a second time in each part, in a fresh chat with the same prompt text, condition and settings — a within-session
reproducibility measurement. The extension sends `repeat_capable: true`; older versions are refused by such stages.

- The repeated item is appended as prompt 8 of 8 in both parts, without the preference question or follow-up.
- Response records keep the original `prompt_id`/`dataset`; only the record key distinguishes repetitions:
  `ground_001_P-`, `ground_001_P-_repeat2`, `ground_001_P+`, `ground_001_P+_repeat2`. Every record carries
  `repeat_index` (1 or 2) and `is_repeat`, plus `model_slug`/`model_slug_source` (`dom` attribute or `react` props —
  on the late-2026 layout the *requested* model at `safetyReview.requestModel`) and `request_model`/`thinking_effort`
  from the page's own outgoing conversation request. `interceptor.js` (a MAIN-world content script) records only those
  two fields from request bodies, and only while a study step has armed it; nothing else of the request is kept.
- Chat setup (v1.8.0): advancing to a prompt step only shows it; setup runs when the participant clicks **Set up
  this chat** (a link at the top of the step; clicking it again re-runs the whole setup). Setup opens the right kind of chat, applies Personalized /
  Unpersonalized (one pick, one reload), sets thinking to Instant and the model to GPT-6 through the composer pill's
  popover (slider to Instant, GPT-6 in the list behind the header; up to three tries, each verdict a fresh re-read of
  the controls, never an echo of the clicks), and inserts the prompt. Next to the link a passive status reads "Setting up
  this chat…" / "✓ Chat ready"; indented under it is a read-only checklist of three items — chat type; Thinking:
  Instant · Model: GPT-6 (or "Think is off" on Free/Go); Prompt inserted — each gray ○ or green ✓, never red, never
  a checkbox. An item turns green only once it is verified in the current chat after its setup ran (the tab may
  still show the previous step's chat, and new chats revert to the default model), so a new step starts all gray.
  "Prompt inserted" compares a hash of the composer's draft (`draft_hash`), never the text itself; the prompt block
  sits under that item. After the checklist, flush left: "Press ↑ to send the prompt." Check & save is the only place errors are reported, each with a single
  remedy (Set up this chat again); there is no manual paste fallback. "Not working?" expands to one action, Copy diagnostic
  info, with the instruction to paste it in a message to the research team on Prolific.
- Model enforcement: the study wants **GPT-6 with Instant thinking**. Request payloads show Instant as a bare model
  name and Thinking as a `-thinking` suffix plus a `thinking_effort` field. A send's own request/slug always outranks
  the pre-send popover reading; green never carries across chats (ChatGPT hydrates new chats back to the default, so
  arriving at an empty composer drops every per-chat reading), and a changed resting pill label after verification
  ("Instant" = the GPT-6.2 default, "6 Instant" = GPT-6) triggers a quiet in-place re-apply that keeps the prompt.
  A response from a wrong model or effort (e.g. the versioned `gpt-6-2` default) always blocks Check & save. On
  Free/Go the Think toggle is read passively (never pressed); Think on blocks Check & save.
- Freshness: records store `user_message_id`/`response_message_id` (read from the DOM, or from ChatGPT's React
  props when the DOM no longer exposes them); a conversation whose ids were already captured for the same prompt
  is rejected. Repeated records carry `freshness` — `message_ids` (strongest), `generation_observed`, or
  `empty_chat_observed` — and manually pasted repeats are flagged `freshness_unverified`. Without ids, a re-shown
  old Temporary Chat (e.g. via browser back) is indistinguishable from a fresh one: a documented limitation.
  Identical response text alone is never rejected — independently generated identical answers are valid data.
- Legacy stages return no `repeat` and keep the seven-prompt flow; schema-v6 sessions in progress are migrated
  in place to v7 (never wiped) when the extension updates.
- **Quotas vs capacity** (`20261206130000_allocator_fallback.sql`): prompt and repeat targets are met exactly as
  long as a complete exact battery exists — the normal case. Expiry + late-submission churn can make exactness
  impossible (a re-issued set that is also submitted late double-counts); the allocator then builds the complete
  battery with the fewest quota violations (least-over prompts, a repeat placed in a nonrepeat-full category
  absorbs its violation) and lists overflowed categories in `exhausted`, instead of refusing mid-stage. What is
  hard is the stage's participant capacity: the smallest category sum of active targets, counting distinct
  participants with pending or submitted work. Because capacity sums *active* targets, deactivating a prompt
  mid-stage also lowers capacity (possibly below the live count, closing admission) — adjust the remaining
  targets if recruitment should continue. At capacity new keys get "stage target reached" (HTTP 409);
  existing participants still resume and submit, so late submissions can overshoot the final count slightly —
  accepted, since legitimate data is never discarded to enforce exact quotas.
- **Fail closed**: if an active Supabase target is missing from `battery.json` (or a battery category has no
  eligible active prompts), every allocation on the stage is refused — fix the battery or deactivate the target
  before recruiting. Expected refusals reach the extension as 4xx with the message shown to the participant.

Test locally (Postgres + psycopg2, no supabase CLI needed): `python3 scripts/simulate_allocation.py`.
Deploy: `supabase db push`, then `supabase functions deploy allocate submit` (config.toml sets `verify_jwt = false` for
both — required, since the publishable key is not a JWT), then paste the project's publishable key into `SUPABASE_KEY` in
`study.js`. Smoke-test with that same publishable key in the `apikey` header — POST `/functions/v1/allocate` with
`{"participant_key":"smoke_test"}`, check the `assignments` rows, POST `/functions/v1/submit` and confirm it returns
`{"updated":…}` rather than a 401 — then delete the `smoke_test` rows.

## Files

| | |
|---|---|
| `study.js` | profile-card prompt, per-prompt follow-ups, consent text, step order |
| `sidepanel.js` | the panel's steps and checks |
| `chatgpt.js` | reads and fills the ChatGPT page (update its selectors if ChatGPT changes) |
| `interceptor.js` | MAIN-world content script: records the model/thinking effort of outgoing sends while armed |
| `store/` | Chrome Web Store listing text and images |
| `scripts/test_e2e.py` | end-to-end test against a mocked ChatGPT |
| `scripts/simulate_allocation.py` | allocator scenario simulation against a local Postgres |
| `supabase/` | allocator: SQL migration, Edge Functions, local-test schema |
| `scripts/verify.js` | tamper check for submitted files: `node scripts/verify.js data/*.json` |
| `scripts/qualtrics_upload_check.js` | paste into the Qualtrics upload question's JS to reject bad files at upload |

## Release

Bump `version` in `manifest.json`, then zip and upload it in the Chrome Web Store dashboard:

```sh
zip -qr ../piw-extension.zip manifest.json background.js chatgpt.js interceptor.js study.js sidepanel.* assets icons -x "*.DS_Store"
```
