# Models, privacy and policies

[← Back to the README](../README.md)

Which models can take part, what each surface can do, and how to keep a project local.

- [Requirements](#requirements)
- [Members](#members)
- [Where each surface differs](#where-each-surface-differs)
- [Neutral by design](#neutral-by-design)
- [Workspace policy](#workspace-policy)

## Requirements

- Node 24+, `pnpm`
- `claude`, `codex`, and `agy` (Google **Antigravity CLI** — the `gemini` member's
  backing CLI; the old Gemini CLI is sunset 2026-06-18) installed and authenticated
- `ollama` installed, with the model pulled for whichever local member(s) you use:
  `local-qwen` → `qwen3.5:27b` (default roster), `local-deepseek` → `deepseek-r1:32b`,
  `local-gemma` → `gemma4:26b`. Override `local-qwen`'s model with `COUNCIL_LOCAL_MODEL`.
- Verify everything responds: `pnpm council doctor`

```
pnpm install
```

## Members

Default roster: `claude, codex, gemini, local-qwen`. Pick any subset per run with
`--members`, e.g. `--members claude,gemini`. Adding a model is one entry in
`engine/src/registry.ts` and it shows up everywhere (`--members`, `doctor`, web checkboxes).

| id | backed by | notes |
|----|-----------|-------|
| `claude` / `codex` | your CLI subscriptions | honor `--effort` |
| `gemini` | `agy -p` (Google Antigravity CLI) | the Gemini voice; runs via `agy` since Gemini CLI is sunset 2026-06-18; honors `--effort` |
| `local-qwen` | Ollama `qwen3.5:27b` (HTTP API, thinking off) | strong general local model (default local voice) |
| `local-deepseek` | Ollama `deepseek-r1:32b` (HTTP API) | reasoning model; its `<think>…</think>` chains are stripped automatically |
| `local-gemma` | Ollama `gemma4:26b` (HTTP API, thinking off) | distinct (Google) local lineage |

The local members are free, private, and offline-capable. **They share a
concurrency group**: within a stage the council runs Ollama members **one at a
time** (other members still run in parallel), so two large local models never
load into memory at once. Run more than one when you want the diversity and have
the RAM, e.g. `--members claude,local-qwen,local-deepseek`.

## Where each surface differs

| Surface | Input | Readiness | Persistence | Recheck | Preview/fingerprint | Budget |
|---|---|---|---|---|---|---|
| CLI `council` | Question, stdin, contained `--file` inputs, or Git selectors `--diff`, `--staged`, `--base`. Git review supports scoped paths and reference attachments. | Ordinary readiness or workspace policy’s private checks before dispatch. Skips have reasons. | Saves by default. `--no-save`, no-save policy and cancellation suppress saves. `log <id> --json` reads the saved record. | `review --recheck` uses saved same-workspace Git review findings. Supports `--preview`. | Plain preview is capture-only. Structured Git review/critique preview uses `--preview --json`. Guard execution with `--require-fingerprint`. | Structured Git preview shows `callBudget`. `--deadline` accepts 10–3600 s. Quick defaults to 120 s. |
| MCP `ask_council` and `preview_council` | Question and inline text artifact for ask. Optional member IDs for readiness preview. | Ordinary readiness. Any account workspace policy blocks generic ask, including on a bound server. | Ask saves by default, subject to `noSave` and cancellation. Generic ask records have no workspace metadata. | Unavailable for generic ask records. | `preview_council` reports readiness. `targetTool` is `ask_council` when unbound and `review_diff` when bound. No fingerprint. | Quick ask has a 120 s deadline. No preview call ceiling. |
| MCP `review_diff` and `recheck_diff` | Bound Git worktree. Review takes selector, literal paths, optional untracked additions and reference files. Recheck takes a saved parent ID and findings selection. | The bound workspace’s policy applies. Review checks usable members. Recheck checks the chosen member only when evidence can be sent. | Review saves by default with workspace metadata. Recheck writes a linked child, also with workspace metadata. `noSave` and no-save policy suppress the corresponding write. | Same-worktree saved Git review with usable findings and known patch boundaries. Zero or one model call. | `review_diff` with `preview: true` returns a plan. `requireFingerprint` guards execution. `recheck_diff` has no preview argument. | Review preview shows `callBudget`. `rounds` is `"auto"` or 0–5, and `deadline` is 10–3600 s. Quick defaults to 120 s. Recheck has its own 120 s deadline. |
| Web | Question and pasted text or file loaded into the browser as text. No Git capture. | Ordinary readiness. Shows skips and can return a labelled single-member answer. Any account workspace policy blocks start. | Opt-in for completed runs: set `COUNCIL_WEB_SAVE` to a non-empty value to save; unset or empty disables. User cancellation and orphan abort write nothing. Saved records have no workspace metadata. | Unavailable. | Unavailable. | Per-member timeout. No review call ceiling or review wall-deadline control. |

In the table, ordinary readiness (no generation, no model call) means: hosted members get a CLI `--version` probe, so "available"
means the CLI is present, not that login works; local members get the Ollama CLI version, daemon reachability and
installed-tag checks. A local-only workspace policy replaces it with loopback private-pin verification.

## Neutral by design

So the verdict reflects the arguments, not the brand:

- **No self-ranking.** Each member ranks only its peers' answers (never its own),
  so a model can't inflate its own score. Borda is normalized per ballots cast.
- **Schema-checked ballots.** Each ballot is requested through the CLI's own
  structured-output flag (`claude --json-schema`, `codex --output-schema`,
  `agy --output-format json --json-schema`, Ollama's `format` schema), so malformed rankings and the
  repair retries they cost are rare; a tolerant parser stays as the fallback.
- **Anonymized chairman.** The synthesizer sees the answers as *Response A/B/C…*
  (rank order kept, model names stripped) and is told to weigh the arguments, not
  the source. Ranking needs ≥3 members; with two it's skipped (a single-answer
  ballot is meaningless) and both answers go to the chairman unranked.

## Workspace policy

`council workspace policy [--local-only] [--no-save] [--clear]` shows, sets or clears a
privacy rule for the current workspace (the git top-level, else the directory). Setting
replaces the whole rule; `--clear` removes it; there is no per-run override.

- Storage: `<account home>/.council-workspace-policies/<sha256 of workspace>.json`
  (`0600` in a `0700` directory), outside every repo. The account home comes from the OS
  user record: `HOME` and `COUNCIL_HOME` are ignored. A symlinked, loosely-permissioned,
  corrupt or mismatched file fails closed (exit 2, `Cannot verify workspace policy (...)`).
  Setting a policy is refused (exit 2) when the account home is inside a git work tree
  (e.g. a dotfiles repo at `~`), since a repo could commit or revert the store.
- `--local-only`: only `local-qwen`, `local-deepseek` and `local-gemma` run (their fixed
  tags; `COUNCIL_LOCAL_MODEL` is ignored). Hosted members are dropped with a note, a hosted
  fixed chair becomes `voted`, and an empty roster exits 2. Runs talk to Ollama over
  loopback HTTP (`OLLAMA_HOST` must be a plain `http://` 127.0.0.1/localhost/[::1] address),
  and before any prompt the server must report cloud disabled and each model must be local
  (the whole check is bounded at 10 s; a stalled server exits 2).
  If it is not, disable Ollama cloud in the Ollama app or server config.
- `--no-save`: no run record is written for any outcome.
- `run`, `profile load` and `follow` enforce it (follow only from the same workspace, and
  `follow --run <id>` of a run saved in a policy workspace only from that workspace, exit 2
  otherwise). Every `--diff` capture, policy or not, disables textconv, ignores inherited
  `GIT_*` variables and refuses a diff from any other top-level than the checked workspace. `council eval` and interactive mode refuse in a policy
  workspace; MCP `ask_council` and web `POST /run` refuse while any policy exists.
- Every policy run prints `Workspace policy active: members=... chair=... save=...` on stderr.
