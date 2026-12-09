-- Label collection for the AI-texture ("지지직") problem.
--
-- WHY THIS SHAPE.  The database already had a label for an audio defect:
-- `audio_qc_reports.risk_level = 'HIGH'` with the code NOISE_HIGH, 51 tracks.
-- It was measurably false, and it failed in three ways this schema is built to
-- make impossible:
--
--   1. The same track appeared as both HIGH and LOW, with identical
--      measurements, because nothing stopped two contradictory rows.
--      -> a judgement here is a COMPARISON between two tracks, and the pair is
--         the unit, so "A is harsher than B" and "B is harsher than A" are the
--         same row's two directions rather than two rows nobody reconciles.
--   2. It covered 2.3% of the catalogue from 22 artists, so the label was
--      confounded with provenance -- a detector trained on it would learn
--      which artist, not which defect.
--      -> `pair_artist_profile_id` is NOT NULL and both tracks must share it.
--         Every judgement is a within-artist contrast, which the catalogue can
--         supply: 139 of 140 artists have 4+ tracks (17,235 of 17,236).
--   3. Its sibling `distortion_score` was 0.000 to 0.022 across all 393 rows,
--      a metric measuring nothing, and nobody noticed because nothing checked
--      it against anything.
--      -> `label_validation_runs` records the check, with the measured
--         separation, so a label set that separates nothing says so in a row
--         rather than in nobody's head.
--
-- WHY PAIRWISE AND NOT A RATING.  "Does this track sound 지지직? 1-5" drifts
-- between listeners and within one listener across a session; the anchor moves.
-- "Which of these two is harsher" has no anchor to drift.  Two tracks from the
-- same artist, played back to back, is the comparison a human can actually
-- make reliably, and it is also exactly the contrast the measurement side
-- needs.
--
-- WHY NOT PASSIVE SIGNAL.  Measured before writing this: `stream_events`
-- start/complete cannot be paired per play (98,517 completes against 102,278
-- starts, so the ratio exceeds 1 on 230 tracks); `track_play_events` has only
-- 39 tracks with 50+ plays and its completion_ratio saturates at 0.500; and
-- the listening context is unattended store background music, where the 4-5%
-- abandonment is store operations rather than a listener reacting to a track.
-- There is no usable behavioural label in 240k plays.

begin;

-- ── What a listener was asked, and what they said ──────────────────────────
create table if not exists harshness_pair_judgements (
  id                      uuid primary key default gen_random_uuid(),

  -- The pair.  Ordered by uuid so (A,B) and (B,A) are one pair, which is what
  -- makes a contradictory second row impossible rather than merely unlikely.
  track_lo_id             uuid not null references tracks(id) on delete cascade,
  track_hi_id             uuid not null references tracks(id) on delete cascade,
  pair_artist_profile_id  uuid not null,

  -- Which one the listener said was harsher, or that they could not tell.
  -- 'lo' / 'hi' / 'same' -- "same" is a real answer and has to be recordable,
  -- because forcing a choice on an indistinguishable pair manufactures signal.
  verdict                 text not null
                            check (verdict in ('lo', 'hi', 'same')),

  -- How sure, 1-3.  Not a quality score: a weight, so an uncertain judgement
  -- can be kept and down-weighted instead of discarded or trusted equally.
  confidence              smallint not null default 2
                            check (confidence between 1 and 3),

  -- Who, and under what.  Headphones against a phone speaker is not the same
  -- question, and a label set that mixes them without recording which is a
  -- label set whose disagreements cannot be explained.
  judge_id                uuid not null,
  listening_device        text not null
                            check (listening_device in
                                   ('headphones', 'monitors', 'laptop',
                                    'phone', 'store_speaker', 'other')),

  -- Which part each side was heard from, in seconds.  A judgement about the
  -- intro is not a judgement about the chorus.
  excerpt_start_sec       numeric not null default 0,
  excerpt_length_sec      numeric not null default 20,

  -- Order presented, so a bias toward whichever played first is measurable
  -- rather than baked in.  True when track_lo_id was played first.
  lo_played_first         boolean not null,

  -- Free text, optional.  Read, never aggregated -- it is where a listener
  -- says "it is the cymbals" and the next measurement gets its hypothesis.
  note                    text,

  created_at              timestamptz not null default now(),

  constraint pair_is_ordered    check (track_lo_id < track_hi_id),
  constraint pair_is_two_tracks check (track_lo_id <> track_hi_id)
);

-- One judgement per judge per pair per excerpt.  A judge may be asked the same
-- pair again on a DIFFERENT excerpt (that is signal about the track, not
-- noise), but not the same excerpt twice -- that is where the old table's
-- contradictions came from.
create unique index if not exists harshness_pair_once_per_judge
  on harshness_pair_judgements
     (judge_id, track_lo_id, track_hi_id, excerpt_start_sec);

create index if not exists harshness_pair_by_artist
  on harshness_pair_judgements (pair_artist_profile_id);
create index if not exists harshness_pair_by_track_lo
  on harshness_pair_judgements (track_lo_id);
create index if not exists harshness_pair_by_track_hi
  on harshness_pair_judgements (track_hi_id);

-- ── Whether the labels separate anything, recorded ─────────────────────────
--
-- The row that `audio_qc_reports` never had.  A label set is not usable
-- because it exists; it is usable when some measurable feature tells its two
-- sides apart on held-out data.  Writing the attempt down -- including the
-- failures -- is what stops a dead label from being trusted for months.
create table if not exists label_validation_runs (
  id                  uuid primary key default gen_random_uuid(),

  -- What was tested.
  judgement_count     integer not null,
  pair_count          integer not null,
  artist_count        integer not null,
  feature_name        text not null,

  -- On the half used to pick the feature, and the half held back.  Both,
  -- always: with ~50 candidate features a separation will be found on any
  -- single split by chance, and the held-out number is the one that means
  -- something.
  discovery_auc       numeric,
  holdout_auc         numeric,
  holdout_p_value     numeric,

  -- Agreement among judges on the pairs they share.  A feature cannot be
  -- expected to beat the humans' own consistency, so this is the ceiling the
  -- AUC above is read against.
  judge_agreement     numeric,

  verdict             text not null
                        check (verdict in ('separates', 'inconclusive',
                                           'does_not_separate')),
  notes               text,
  created_at          timestamptz not null default now()
);

commit;
