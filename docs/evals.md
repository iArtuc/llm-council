# Evals

[← Back to the README](../README.md)

How we measure whether the council beats a single model.

- [Evals: does the council beat a single model?](#evals-does-the-council-beat-a-single-model)

## Evals: does the council beat a single model?

`council eval` runs a question set through the council and compares the verdict
with what each member said on its own:

    pnpm council eval --dry-run                      # canned members, no model calls
    pnpm council eval --yes --members claude,codex,gemini --rounds 0 --effort low

> **Cost warning.** A real eval makes real model calls on your subscriptions —
> per question: every member answers and ranks (and debates, and ranks again, if a
> debate runs), the chairman synthesizes and the judge grades. The bundled 6
> questions with the default 4 members are about 60 calls with `--rounds 0` and up
> to about 110 when a debate runs (plus one retry per ranking that comes back malformed;
> the estimate shows that upper bound too). Without `--yes`
> the command prints its call estimate and exits without spending anything. Keep
> it small: `--rounds 0`, `--effort low`, fewer `--members`, or your own short
> `--questions` file.

### Review eval: `council eval --suite review`

Measures diff review on labelled patches: 12 bundled synthetic patches in
`evals/review/` (8 with known defects, 4 clean controls, each under 60 lines;
`manifest.json` holds the labels, which never reach a prompt). Each patch goes through three arms,
one at a time, first arm rotating: **quick** (`--quick` review, one fixed `claude` chair),
**full** (ranking and chair fallback, `--rounds 0`) and **solo** (one reviewer through the
production one-reviewer path, `soloReview`, so a findings-only reply is `failed`; older runs
showed `no_verdict`). All get the same patch and review task.

A harder set, `h01`-`h12`, is made of real diffs from this repo: 8 that shipped 22 bugs, and 4 with no known bug.
Nine of the 22 were found by the set's first hosted run and labelled after we confirmed them, so that run's score flatters the council. It runs only when named: `--fixture h01,h02,...`.

    pnpm council eval --suite review --dry-run --no-save   # canned members, nothing spent
    pnpm council eval --suite review --yes                 # real run

Select a smaller run with `--fixture <ids>`, `--arms <quick,full,solo>`, `--chair <id>` and
`--solo <id>`. Leaving out `--yes` previews the estimate with zero calls. Two smoke commands:

    # hosted
    pnpm council eval --suite review --fixture r05,r09 --arms quick,solo --members codex,gemini,local-qwen --chair codex --solo codex --effort low --yes
    # free, local
    pnpm council eval --suite review --fixture r05 --arms solo --members local-qwen --solo local-qwen --yes --no-save

- **Matching:** a finding scores when its path and side match a defect's anchor, its
  line is within the anchor's tolerance (0..2, same hunk), and its title or impact contains one
  of the defect's accepted phrases (case and spacing ignored). Assignment is a maximum
  one-to-one match; TP = matched, FP = unmatched finding, FN = unmatched defect. A correct
  paraphrase that is not on the accepted list is scored as a miss.
- **Report:** per arm, verdict rate, clean-pass rate, micro precision and recall (`n/a` for
  a zero denominator), parse failures, dropped findings, median wall time and model calls;
  then a fixture-by-arm table with each arm's outcome (`verdict`, `single_member`,
  `no_verdict`, `failed`). A failed arm misses all its labels; it is never a clean pass.
- **Flags:** `--members` (full needs 3, quick 2, solo alone 1; `claude` is not required),
  `--fixture`, `--arms` (run in canonical quick, full, solo order), `--chair` (default `claude`
  if a member, else the first member; the quick and full chair) and `--solo` (default the chair).
  The report shows the actual chair when it differs from the preferred one. `--effort` (default
  `low`), `--deadline` (default 120) and `--chair-reserve` (default 30, quick arm only),
  `--yes`, `--dry-run`, `--no-save`. `--chair`, `--solo`, `--deadline` and `--chair-reserve` exit 2
  when their arm is not selected. `--questions`, `--judge`, `--rounds`, `--chairman`,
  `--mode` and `--quick` exit 2.
- **Budgets and wall caps:** the first stderr line, the report's `Budgets:` line and `budgets` in
  `results.json` carry the timers that apply to the selected arms (default with all arms: `Budgets per
  fixture — quick 120s wall, 90s answer cutoff, 30s chair reserve. Full 600s wall. Solo 300s wall. Per call
  after dispatch — 300s first-output grace, 90s stream idle, 1200s ceiling. The earliest applicable timer
  wins.`; unselected arms are omitted). `--solo-wall-cap <s>` (default 300) and `--full-wall-cap <s>`
  (default 600) are integers 10..3600 and exit 2 when their arm is not selected. Each fixture arm gets a fresh
  cap that covers queueing, retries and chair fallback; when it fires nothing more is dispatched, the arm
  is `failed` (solo) or `no_verdict`/`failed` (full) with `wallCapHit: true`, and the plan continues.
- **Failures:** a `## Failures` table (and `failures` per arm in `results.json`) lists, per failed
  or degraded arm, the member, stage, kind, reason (`no-output`, `idle`, `ceiling`, `cutoff`, `wall-cap`,
  `quick-deadline`), elapsed time and a one-line message; raw provider output is never included. Results
  saved before this existed show `Failures: diagnostics unavailable`.
- **`--strict`:** exit 1 (after the report and the save) when a selected arm has no review
  (`single_member`, `no_verdict`, `failed`), a findings parse error or a hit wall cap. Recovered member
  failures, dropped findings and scores don't count, and a Ctrl-C keeps its 130/143/129.
- **Phrase misses:** a `## Phrase misses` section (and `phraseMisses` in `results.json`) lists
  unmatched findings that sit at an unmatched defect's location but miss its accepted phrases. It
  is a diagnostic and changes no score.
- **Cost:** per fixture with N members, quick is N+1 calls (up to N+1), full 2N+1 (up to 4N), solo
  1; summed over the selected arms. With the default 4 members and all arms that is 12 × 15 = 180
  calls, up to 264. The estimate is
  the first line on stderr, even with `--yes`; without `--yes` nothing runs. A missing member CLI
  fails the run before any call.
- Results go to `COUNCIL_HOME/evals/<id>/` (`results.json`, `report.md`).

- **Questions:** `evals/questions.json` by default, or `--questions <file>`: a JSON
  array of `{ "id", "question", "mode"?: "ask"|"decide", "reference"?, "rubric"? }`
  (at most 100 questions; question ≤ 8000 chars, reference/rubric ≤ 4000 each — checked
  before any call).
- **Single-model baseline:** each member's opening answer from the council's answer
  stage — the same prompt it would get alone, so it costs no extra calls.
- **Judge:** `--judge <member>` (default: the fixed chairman, else the first member;
  `--judge none` skips scoring) grades the verdict and every single answer 1–10,
  anonymized and shuffled, against the reference/rubric when given. It is still one
  model, so it may favour its own style — pick a judge outside the roster if you can.
- **Report:** reviewer agreement on the top answer (from the rank ballots), mean
  judge score per candidate with how many questions it was scored on and how many
  answers failed (a mean leaves failures out, so read it with those counts; a council
  failure counts as a loss), council vs best single (win/tie/loss), and calls / time
  / tokens / cost for the whole council vs each member alone. Printed and saved to
  `~/.council/evals/<id>/{results.json,report.md}` (`--no-save` skips saving).
