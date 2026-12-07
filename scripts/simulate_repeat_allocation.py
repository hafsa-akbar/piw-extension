"""Tests allocate_prompts_v2 against the LOCAL piw_repeat_test scratch database (never production).

Run after scripts/piw_test_repeat_allocator.sql (sequential batches). This adds: full-board all-pending
allocation across seeds, null eligibility, concurrency at saturation, same-key races, expiry + slot
re-issue, resume in every state, late submission (including a deterministic hard-deadlock construction),
and the legacy-stage fallthrough. Leaves the scratch db with assignments truncated and no active stage.
Usage: python3 scripts/simulate_repeat_allocation.py
"""
import json, random, subprocess, sys
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

import psycopg2

DB = "piw_repeat_test"
conn = psycopg2.connect(dbname=DB); conn.autocommit = True

def q(sql, args=None, one=False):
    with conn.cursor() as cur:
        cur.execute(sql, args)
        return (cur.fetchone() if one else cur.fetchall()) if cur.description else None

def ok(cond, msg):
    print("PASS" if cond else "FAIL", msg)
    if not cond: sys.exit(1)

ok(q("SELECT current_database(), inet_server_addr()", one=True) == (DB, None), "local scratch database over a unix socket")

# The exact eligibility the Edge Function would build from the live battery.json (read-only fetch).
raw = json.loads(subprocess.run(["curl", "-sf", "https://raw.githubusercontent.com/hafsa-akbar/llm-personalization-ecological-validity/main/battery.json"],
                                capture_output=True, text=True, check=True).stdout)
ELIGIBLE = {k.replace(".csv", ""): v for d in raw["datasets"] for k, v in ([(d, None)] if isinstance(d, str) else d.items())}
targets = q("SELECT category, prompt_id FROM stage_prompt_targets WHERE stage_id='full_part_1' AND is_active")
ok(all(c in ELIGIBLE and (ELIGIBLE[c] is None or p in ELIGIBLE[c]) for c, p in targets),
   f"all {len(targets)} active full_part_1 targets exist in the live battery.json (else every allocation fails closed)")

def allocate(pid, eligible=ELIGIBLE, capable=True, c=None):
    with (c or conn).cursor() as cur:
        cur.execute("SELECT allocate_prompts_v2(%s,%s,0.6,90,%s)", (pid, json.dumps(eligible), capable))
        return cur.fetchone()[0]

def refused(pid, part, **kw):  # the allocation must raise, mentioning `part`, and leave no rows
    try: allocate(pid, **kw); return False
    except psycopg2.Error as e:
        return part in e.diag.message_primary and q("SELECT count(*) FROM assignments WHERE participant_key=%s", (pid,), one=True)[0] == 0

def submit(pid):
    return q("SELECT submit_assignments(%s,'full_part_1')", (pid,), one=True)[0]

def sane(r, exact=True):  # 7 categories, repeat present and equal to its category's assignment; exact = no overflow
    return (set(r["assignments"]) == set(ELIGIBLE) and not r["existing"] and
            r["assignments"][r["repeat"]["category"]] == r["repeat"]["prompt_id"] and
            (r["exhausted"] == [] or not exact))

def quotas_exact():
    return not q("""SELECT 1 FROM stage_prompt_targets t LEFT JOIN assignments a ON a.stage_id=t.stage_id
        AND a.category=t.category AND a.prompt_id=t.prompt_id AND a.status IN ('pending','submitted')
        WHERE t.stage_id='full_part_1' GROUP BY t.category,t.prompt_id,t.target,t.repeat_target
        HAVING count(a.*)<>t.target OR count(a.*) FILTER (WHERE a.is_repeat)<>t.repeat_target""")

def per_participant_ok():
    return not q("""SELECT 1 FROM assignments GROUP BY participant_key
        HAVING count(*)<>7 OR count(DISTINCT category)<>7 OR count(*) FILTER (WHERE is_repeat)<>1""")

def reset(): q("TRUNCATE assignments")

def fill(n, prefix):  # n fresh participants, all left pending
    out = {}
    for i in range(n):
        r = allocate(f"{prefix}{i:03d}")
        assert sane(r), r
        out[f"{prefix}{i:03d}"] = r
    return out

def expire(pid): q("UPDATE assignments SET expires_at = now() - interval '1 minute' WHERE participant_key=%s", (pid,))

q("UPDATE study_stages SET is_active = (id = 'full_part_1')")

# 1: full board held entirely pending (the user's SQL never holds more than 10), repeated across seeds
for seed in range(5):
    reset(); fill(120, f"s{seed}_")
    ok(per_participant_ok() and quotas_exact(), f"seed {seed}: 120 all-pending, 7 unique categories + 1 repeat each, exact quotas")
    ok(refused("overflow", "stage target reached"), f"seed {seed}: 121st refused, no rows written")
for i in range(120): submit(f"s4_{i:03d}")
ok(q("SELECT count(*) FROM assignments WHERE status='submitted'", one=True)[0] == 840 and quotas_exact(), "full board submits to 840 rows, quotas still exact")

# 2: eligibility shapes the Edge Function can send: null lists (no GitHub restriction) and missing categories
reset()
r = allocate("nulls", eligible={c: None for c in ELIGIBLE})
ok(sane(r), "null eligibility lists allocate normally")
ok(refused("sixcats", "expected seven battery categories", eligible={c: v for c, v in ELIGIBLE.items() if c != "sbb"}), "six-category battery refused")
ok(refused("dropped", "active target missing from battery",
           eligible={**ELIGIBLE, "sbb": [p for p in ELIGIBLE["sbb"] if p != "sbb_003"]}),
   "a battery missing an active target fails closed")

# 3: concurrency at saturation — fill to 110, race 30 fresh keys on their own connections
reset(); fill(110, "c")
def racer(pid):
    rc = psycopg2.connect(dbname=DB); rc.autocommit = True
    try: return pid, allocate(pid, c=rc), None
    except psycopg2.Error as e: return pid, None, e.diag.message_primary
    finally: rc.close()
with ThreadPoolExecutor(30) as ex: res = list(ex.map(racer, [f"race{i}" for i in range(30)]))
wins = [r for r in res if r[1]]; losses = [r for r in res if not r[1]]
ok(len(wins) == 10 and all(m == "stage target reached" for _, _, m in losses), "30 racing keys for 10 slots: exactly 10 win, losers told why")
ok(q("SELECT count(*) FROM assignments WHERE participant_key LIKE 'race%%'", one=True)[0] == 70 and quotas_exact() and per_participant_ok(),
   "racing losers wrote no rows; quotas exactly full, never exceeded")

# 4: one key raced 10 ways gets one allocation set
reset()
with ThreadPoolExecutor(10) as ex: res = list(ex.map(racer, ["dupe"] * 10))
ok(all(m is None for _, _, m in res)
   and len({json.dumps({k: r[k] for k in ("assignments", "repeat")}, sort_keys=True) for _, r, _ in res}) == 1
   and sum(1 for _, r, _ in res if not r["existing"]) == 1
   and q("SELECT count(*), count(*) FILTER (WHERE is_repeat) FROM assignments", one=True) == (7, 1), "same key raced 10x: one set, one repeat")

# 5: expiry releases the exact slots; the expired participant still resumes their original allocation
reset(); board = fill(120, "e")
A = "e000"; expire(A)
n1 = allocate("N1")  # the expire sweep runs inside this call; only A's released slots remain
ok(not n1["existing"] and n1["assignments"] == board[A]["assignments"] and n1["repeat"] == board[A]["repeat"],
   "expired slots are re-issued: the next participant receives exactly the released set")
back = allocate(A)
ok(back["existing"] and back["assignments"] == board[A]["assignments"] and back["repeat"] == board[A]["repeat"],
   "the expired participant resumes their original assignments and repeat, even after re-issue")

# 6: late submission after re-issue double-counts the set — overshoot, then the door closes
s = submit(A)
ok(s["updated"] == 7, "late submission accepted after expiry")
over = q("""SELECT t.category, t.prompt_id, count(a.*)-t.target FROM stage_prompt_targets t JOIN assignments a
    ON a.stage_id=t.stage_id AND a.category=t.category AND a.prompt_id=t.prompt_id AND a.status IN ('pending','submitted')
    WHERE t.stage_id='full_part_1' GROUP BY t.category,t.prompt_id,t.target HAVING count(a.*)>t.target ORDER BY 1""")
ok(len(over) == 7 and all(n == 1 for *_, n in over), f"late submit over-fills the re-issued set by one each: {[f'{c}/{p}' for c, p, _ in over]}")
again = allocate(A)
ok(again["existing"] and again["assignments"] == board[A]["assignments"] and again["repeat"] == board[A]["repeat"],
   "submitted participant still resumes the identical allocation")
ok(refused("afterlate", "stage target reached"), "board over-full: new participants refused")

# 6b: multiple expirations refill exactly (whole sets are released, so an exact battery always exists);
# then all five return late and submit — capacity overshoots but every set stays complete
reset(); board = fill(120, "m")
five = [f"m{i:03d}" for i in range(40, 45)]
for p in five: expire(p)
refills = [allocate(f"rm{i}") for i in range(5)]
ok(all(sane(r) for r in refills) and quotas_exact(), "five expiries refill exactly: no overflow reported, quotas exact")
for p in five:
    r = allocate(p)
    assert r["existing"] and r["assignments"] == board[p]["assignments"] and r["repeat"] == board[p]["repeat"], p
    assert submit(p)["updated"] == 7, p
ok(q("SELECT count(DISTINCT participant_key) FROM assignments WHERE status IN ('pending','submitted')", one=True)[0] == 125
   and per_participant_ok(), "all five return late and submit: 125 live sets, every set complete")
ok(refused("after5", "stage target reached"), "capacity stays closed after the late returns")

# 7a: A's late submit lands while TWO other participants (repeat categories X and Y, both different from
# A's) are expired. Depending on how the pair's released prompts collide with A's over-counted ones, fresh
# keys are either admitted OVER QUOTA (the overshoot leaves another prompt one under) or cleanly refused.
reset(); board = fill(120, "d")
A = "d000"; az = board[A]["repeat"]["category"]
(e1, x), (e2, y) = q("""SELECT DISTINCT ON (category) participant_key, category FROM assignments
    WHERE is_repeat AND category <> %s AND participant_key <> %s ORDER BY category LIMIT 2""", (az, A))
assert x != y != az
expire(A); allocate("N1"); expire(e1); expire(e2)
ok(submit(A)["updated"] == 7, "overshoot setup: A submits late while two repeat categories sit expired")
ok(sane(allocate("extra0"), exact=False) and per_participant_ok(), "the freed capacity seat is refilled with a complete battery")
ok(refused("extra1", "stage target reached"), "at capacity, new keys are refused with the admission message")

# 7b: same shape, but the expired pair's nonrepeat prompts collide with A's in each other's repeat
# categories — the over-count cancels the released slots exactly and X and Y are nonrepeat-full at every
# prompt: the construction that permanently deadlocked the pre-fallback allocator.
for attempt in range(5):
    reset(); board = fill(120, "d")
    A = "d000"; az = board[A]["repeat"]["category"]
    pair = q("""WITH rep AS (SELECT participant_key pk, category rc FROM assignments WHERE is_repeat),
        a_rows AS (SELECT category, prompt_id FROM assignments WHERE participant_key=%(a)s AND NOT is_repeat)
      SELECT e1.pk, e1.rc, e2.pk, e2.rc FROM rep e1 JOIN rep e2 ON e1.rc <> e2.rc AND e1.pk <> e2.pk
      JOIN assignments n1 ON n1.participant_key=e1.pk AND NOT n1.is_repeat AND n1.category=e2.rc
      JOIN a_rows ay ON ay.category=e2.rc AND ay.prompt_id=n1.prompt_id
      JOIN assignments n2 ON n2.participant_key=e2.pk AND NOT n2.is_repeat AND n2.category=e1.rc
      JOIN a_rows ax ON ax.category=e1.rc AND ax.prompt_id=n2.prompt_id
      WHERE e1.rc <> %(z)s AND e2.rc <> %(z)s AND e1.pk <> %(a)s AND e2.pk <> %(a)s LIMIT 1""",
      {"a": A, "z": az})
    if pair: break
ok(bool(pair), f"colliding expired pair found (attempt {attempt + 1})")
e1, x, e2, y = pair[0]
expire(A); allocate("N1"); expire(e1); expire(e2)
ok(submit(A)["updated"] == 7, "deadlock setup: A submits late; colliding pair expired")
r = allocate("unstuck")
ok(sane(r, exact=False) and r["repeat"]["category"] in (x, y) and r["exhausted"] == [y if r["repeat"]["category"] == x else x],
   f"old deadlock resolves: the repeat absorbs one spent category ({r['repeat']['category']}), the other overflows by one and is reported")
# concurrent fallback: open four more seats while exactness is still broken, race ten keys for them
extra_exp = [p for p in (f"d{i:03d}" for i in range(1, 30)) if p not in (e1, e2)][:4]
for p in extra_exp: expire(p)
with ThreadPoolExecutor(10) as ex: res = list(ex.map(racer, [f"frace{i}" for i in range(10)]))
wins = [r for _, r, _ in res if r]
ok(len(wins) == 4 and all(sane(w, exact=False) for w in wins)
   and all(m == "stage target reached" for _, _, m in res if m) and per_participant_ok(),
   "ten keys racing four fallback seats: exactly four complete batteries, losers refused cleanly")
ok(allocate(e1)["existing"] and allocate(e2)["existing"], "the expired pair can still resume")
submit(e1); submit(e2)
ok(refused("afterpair", "stage target reached"), "their late submissions overshoot the cap; admission stays closed")

# 9: does ONE late submission ever strand the board? 100 seeds: A expires early, fresh keys fill A's
# repeat prompt, A submits late, then keys arrive until 10 consecutive refusals. Records where each
# board ends, every refusal message, and whether any refusal was followed by a later success.
ends, msgs, transients = Counter(), Counter(), 0
for seed in range(100):
    reset()
    a = allocate("A"); rc, rp = a["repeat"]["category"], a["repeat"]["prompt_id"]; expire("A")
    tgt = q("SELECT repeat_target FROM stage_prompt_targets WHERE stage_id='full_part_1' AND category=%s AND prompt_id=%s", (rc, rp), one=True)[0]
    i = 0
    while q("""SELECT count(*) FROM assignments WHERE category=%s AND prompt_id=%s AND is_repeat
               AND (status='submitted' OR (status='pending' AND expires_at > now()))""", (rc, rp), one=True)[0] < tgt:
        allocate(f"f{i}"); i += 1
    submit("A")
    streak, seen = 0, False
    while streak < 10:
        try:
            r = allocate(f"g{i}"); i += 1
            assert sane(r, exact=False), r
            transients += seen; streak, seen = 0, False
        except psycopg2.Error as e:
            msgs[e.diag.message_primary] += 1; streak += 1; seen = True
    ends[q("SELECT count(DISTINCT participant_key) FROM assignments WHERE status IN ('pending','submitted')", one=True)[0]] += 1
    assert per_participant_ok()
print(f"INFO single-late-submit churn over 100 seeds: boards ended at {dict(sorted(ends.items()))} live sets "
      f"(target 120), refusal messages {dict(msgs)}, {transients} refusal(s) later followed by a success")
ok(min(ends) >= 120 and set(msgs) == {"stage target reached"} and transients == 0,
   "no board ever strands below target; only clean admission refusals, none transient")

# 9b: generalized churn — random expiries mid-stage, a random subset returning late (some only after the
# stage closed). Boards must always reach target; deviations stay bounded by the late returns.
ends2, msgs2, dev_tot, dev_rep, transients2 = Counter(), Counter(), Counter(), Counter(), 0
for seed in range(100):
    rng = random.Random(seed); reset()
    pool, i, streak, seen = [], 0, 0, False
    while streak < 10:
        if pool and rng.random() < 0.3:
            submit(pool.pop(rng.randrange(len(pool))))  # a late return mid-stage
        try:
            r = allocate(f"g{seed}_{i}"); i += 1
            assert sane(r, exact=False), r
            transients2 += seen; streak, seen = 0, False
            if rng.random() < 0.15:
                v = q("SELECT participant_key FROM assignments WHERE stage_id='full_part_1' AND status='pending' GROUP BY participant_key ORDER BY random() LIMIT 1", one=True)
                if v: expire(v[0]); pool.append(v[0])
        except psycopg2.Error as e:
            msgs2[e.diag.message_primary] += 1; streak += 1; seen = True
    for p in pool[: len(pool) // 2]: submit(p)  # stragglers return after the stage closed
    ends2[q("SELECT count(DISTINCT participant_key) FROM assignments WHERE status IN ('pending','submitted')", one=True)[0]] += 1
    for d, rd in q("""SELECT count(a.participant_key) FILTER (WHERE a.status IN ('pending','submitted')) - t.target,
           count(a.participant_key) FILTER (WHERE a.is_repeat AND a.status IN ('pending','submitted')) - t.repeat_target
        FROM stage_prompt_targets t LEFT JOIN assignments a ON a.stage_id=t.stage_id AND a.category=t.category AND a.prompt_id=t.prompt_id
        WHERE t.stage_id='full_part_1' GROUP BY t.category, t.prompt_id, t.target, t.repeat_target"""):
        dev_tot[d] += 1; dev_rep[rd] += 1
    assert per_participant_ok()
print(f"INFO generalized churn over 100 seeds: live sets {dict(sorted(ends2.items()))} (target 120), "
      f"refusals {dict(msgs2)}, {transients2} transient(s); per-prompt deviation from target "
      f"{dict(sorted(dev_tot.items()))}, repeat-partition deviation {dict(sorted(dev_rep.items()))}")
ok(min(ends2) >= 120 and set(msgs2) == {"stage target reached"} and transients2 == 0,
   "random expiry/late-return churn: never below target, only clean admission refusals")

# 8: legacy stages fall through to the old allocator: no repeat, old extensions accepted
q("INSERT INTO study_stages (id,name,is_active) VALUES ('legacy_check','fallthrough',false)")
q("""INSERT INTO stage_prompt_targets (stage_id,category,prompt_id,target,is_active)
     SELECT 'legacy_check', category, prompt_id, 5, true FROM stage_prompt_targets WHERE stage_id='full_part_1'""")
q("UPDATE study_stages SET is_active = (id = 'legacy_check')"); reset()
old = allocate("legacy_old", capable=False)
new = allocate("legacy_old", capable=True)
ok("repeat" not in old and set(old["assignments"]) == set(ELIGIBLE) and not old["existing"], "legacy stage + old extension: seven prompts, no repeat")
ok("repeat" not in new and new["existing"] and new["assignments"] == old["assignments"], "legacy stage ignores repeat_capable and resumes identically")

reset(); q("DELETE FROM stage_prompt_targets WHERE stage_id='legacy_check'"); q("DELETE FROM study_stages WHERE id='legacy_check'")
q("UPDATE study_stages SET is_active=false")
print("ALL SCENARIOS PASS (scratch db left empty, no active stage)")
