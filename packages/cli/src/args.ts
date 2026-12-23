import { GitDiffError, validateIncludedPaths } from "./git-diff.js";
import { ChairmanSetting, CouncilMode, DEFAULTS, Effort, EFFORTS, MAX_DEADLINE_SEC, MAX_ROUNDS, MIN_DEADLINE_SEC, RoundsSetting, validateRunId } from "@council/engine";

const MAX_EVIDENCE_REPORTS = 32;
const MODES_LIST = ["ask", "critique", "review", "decide"] as const;

/** `--since`: a UTC date (inclusive from midnight) or a rolling N days. */
export type LogSince = { dateMs: number } | { days: number };

export type Command = "run" | "doctor" | "log" | "follow" | "profile" | "eval" | "mcp";

export interface Args {
  /** `council mcp --worktree <dir>`: registers review_diff, bound to that worktree. */
  mcpWorktree?: string;
  command: Command;
  question?: string;
  mode?: CouncilMode; // undefined => run: "ask"; follow: inherit parent
  /** One literal workspace path per --file, in argument order. */
  files: string[];
  /** One literal workspace path per --context-file (reference material beside a diff), in argument order. */
  contextFiles: string[];
  /** `follow` only: fresh evidence reports from `--file` and `--context-file`, in argument order (never in files/contextFiles). */
  evidence: string[];
  /** `--include-untracked`: review the named untracked `--path` files as in-memory additions (never staged). */
  includeUntracked: boolean;
  effort?: Effort;
  rounds: RoundsSetting;
  chairman: ChairmanSetting;
  /** Single pass: answers + one chairman call, no rank/debate. */
  quick: boolean;
  /** Wall-clock budget in seconds (integer 10..3600); `--quick` defaults it to 120 at run time. */
  deadline?: number;
  /** Quick only: seconds of the deadline kept for the chair after the answer cutoff. */
  chairReserve?: number;
  /** Review eval only: per-fixture wall caps (seconds) of the solo and full arms. */
  soloWallCap?: number;
  fullWallCap?: number;
  /** Review eval only: exit 1 when an arm lacks a review, has a findings parse error or hits its cap. */
  strict: boolean;
  members: string[];
  /** True when parseArgs consumed a --members flag (not merely a "--members" value of another option). */
  membersGiven?: boolean;
  /** Set when the parser consumed a typed --rounds / --chairman voted (not a default). */
  roundsGiven?: boolean;
  votedGiven?: boolean;
  runRef?: string; // `log <id>` positional, or `follow --run <id>`
  noSave: boolean;
  json: boolean;
  /** `pr`: stdout is paste-ready PR Markdown, progress goes to stderr. */
  format: "text" | "pr";
  doctorAll: boolean;
  profileAction?: "save" | "load" | "list" | "delete" | "show" | "default";
  /** `profile default --clear`. */
  profileClear?: boolean;
  /** run/follow: use this saved profile instead of the default one. */
  profile?: string;
  /** run/follow: ignore the default profile. */
  noProfile: boolean;
  profileName?: string;
  profileRest?: string[];
  /** eval: question-set JSON path (default: the bundled evals/questions.json). */
  questionsFile?: string;
  /** eval: judge member id, or "none" to skip scoring (default: the fixed chairman). */
  judge?: string;
  /** eval: which suite to run (default: the question suite). */
  suite?: "questions" | "review";
  /** review eval: fixture ids to run (manifest order is kept by the command). */
  fixtures?: string[];
  /** review eval: arms to run, canonical order (quick, full, solo). */
  arms?: Array<"quick" | "full" | "solo">;
  /** review eval: chair of the quick and full arms. */
  chair?: string;
  /** review eval: reviewer of the solo arm. */
  solo?: string;
  /** eval: canned members, no CLI calls. */
  dryRun: boolean;
  /** eval: confirm a real (subscription-spending) run. */
  yes: boolean;
  /** Review git changes instead of --file/stdin. */
  diff: boolean;
  diffSelector?: "worktree" | "staged" | "base";
  base?: string;
  /** Token right after `--diff` that may be a ref (decided later by main, which needs git). */
  diffRefCandidate?: { token: string; index: number };
  paths: string[];
  preview: boolean;
  /** `--preview --json`: add the exact opening prompt to the structured preview. */
  includePreviewText: boolean;
  /** Guarded diff review: refuse (exit 4) unless the prepared plan has this fingerprint. */
  requireFingerprint?: string;
  /** log filters (`council log` only). */
  logSearch?: string;
  logSince?: LogSince;
  logMember?: string;
  logLimit?: number;
  /** `review --recheck <run-id> --finding <spec>`: recheck saved findings against the worktree. */
  recheck?: string;
  findingSpec?: string;
  /** The positional words (question), so a non-ref `--diff` candidate can be put back in place. */
  questionParts: string[];
}

const DIFF_FLAGS = ["--diff", "--staged", "--base", "--path", "--preview"];
const DIFF_ONLY_RUNS = "--diff, --staged, --base, --path and --preview only apply to runs";

/** --chair-reserve needs the merged options (a profile may supply --quick / --deadline): call after withProfile. */
export function validateChairReserve(a: Args): Args {
  if (a.chairReserve !== undefined) {
    const reviewEval = a.command === "eval" && a.suite === "review"; // the review eval's quick arm needs no --quick
    if (!a.quick && !reviewEval) fail("--chair-reserve only applies with --quick");
    const max = (a.deadline ?? 120) - 5;
    if (!(a.chairReserve >= 5 && a.chairReserve <= max)) fail(`--chair-reserve must be an integer 5..${max} (seconds)`);
  }
  return a;
}

function fail(msg: string): never {
  console.error(msg);
  process.exit(2);
}

const REVIEW_EVAL_REJECTED = ["--questions", "--judge", "--rounds", "--chairman", "--mode", "--quick"];
const REVIEW_EVAL_ONLY = ["--fixture", "--arms", "--chair", "--solo", "--solo-wall-cap", "--full-wall-cap", "--strict"];
const REVIEW_EVAL_ONLY_MSG = "--fixture, --arms, --chair, --solo, --solo-wall-cap, --full-wall-cap and --strict only apply to `council eval --suite review`";
const FINDING_SPEC = /^(all|[1-9]\d*(,[1-9]\d*)*)$/;
const RECHECK_REJECTED = ["--profile", "--rounds", "--chairman", "--quick", "--deadline", "--chair-reserve", "--effort", "--file", "--context-file", "--include-untracked", "--diff", "--staged", "--base", "--path", "--run", "--require-fingerprint"];
const LOG_ONLY_FLAGS = ["--search", "--since", "--member", "--limit"];

function parseSince(v: string | undefined): LogSince {
  const d = v?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (d) {
    const ms = Date.UTC(+d[1], +d[2] - 1, +d[3]);
    const back = new Date(ms);
    if (back.getUTCFullYear() === +d[1] && back.getUTCMonth() === +d[2] - 1 && back.getUTCDate() === +d[3]) return { dateMs: ms };
  } else if (v && /^[1-9]\d*d$/.test(v)) return { days: Number(v.slice(0, -1)) };
  return fail("--since must be a date YYYY-MM-DD or a positive number of days like 7d");
}

const REVIEW_ARMS = ["quick", "full", "solo"] as const;
function parseList(flag: string, v: string | undefined): string[] {
  const items = (v ?? "").split(",").map((x) => x.trim());
  if (!v || v.startsWith("-") || items.some((x) => !x)) fail(`${flag} needs a comma list of non-empty values`);
  if (new Set(items).size !== items.length) fail(`${flag} lists a value twice`);
  return items;
}

function parseDeadline(v: string | undefined): number {
  const n = Number(v);
  if (!v || !Number.isInteger(n) || n < MIN_DEADLINE_SEC || n > MAX_DEADLINE_SEC) fail(`--deadline must be an integer ${MIN_DEADLINE_SEC}..${MAX_DEADLINE_SEC} (seconds)`);
  return n;
}

function parseWallCap(flag: string, v: string | undefined): number {
  const n = Number(v);
  if (!v || !Number.isInteger(n) || n < MIN_DEADLINE_SEC || n > MAX_DEADLINE_SEC) fail(`${flag} must be an integer ${MIN_DEADLINE_SEC}..${MAX_DEADLINE_SEC} (seconds)`);
  return n;
}

export function parseArgs(argv: string[]): Args {
  const a: Args = {
    command: "run",
    rounds: DEFAULTS.rounds,
    chairman: DEFAULTS.chairman,
    members: [...DEFAULTS.members],
    quick: false,
    strict: false,
    noSave: false,
    noProfile: false,
    json: false,
    format: "text",
    doctorAll: false,
    dryRun: false,
    yes: false,
    diff: false,
    paths: [],
    files: [],
    contextFiles: [],
    evidence: [],
    includeUntracked: false,
    preview: false,
    includePreviewText: false,
    questionParts: [],
  };

  // mcp and profile return before the shared scope check below, so check their argv here.
  if ((argv[0] === "mcp" || argv[0] === "profile") && argv.some((t) => REVIEW_EVAL_ONLY.includes(t))) fail(REVIEW_EVAL_ONLY_MSG);
  if ((argv[0] === "mcp" || (argv[0] === "profile" && argv[1] !== "load")) && argv.includes("--include-untracked")) fail("--include-untracked only applies to diff reviews (council review --diff --path <file>)");
  // profile load forwards its trailing flags to a normal run, whose parser validates --context-file.
  if ((argv[0] === "mcp" || (argv[0] === "profile" && argv[1] !== "load")) && argv.includes("--context-file")) fail("--context-file only applies to diff reviews (council review --diff|--staged|--base)");
  if (argv[0] === "profile") {
    const action = argv[1];
    if (action !== "save" && action !== "load" && action !== "list" && action !== "delete" && action !== "show" && action !== "default") {
      fail('Usage: council profile <save|load|list|delete|show|default> [name] [...]');
    }
    a.command = "profile";
    a.profileAction = action;
    if (action === "default") {
      const rest = argv.slice(2);
      a.profileClear = rest.includes("--clear");
      const names = rest.filter((t) => t !== "--clear");
      if (names.length > 1 || (a.profileClear && names.length > 0)) fail("Usage: council profile default [name | --clear]");
      a.profileName = names[0];
      return a;
    }
    if (action === "list") return a;
    a.profileName = argv[2];
    if (!a.profileName) fail(`council profile ${action} needs a profile name`);
    if (action === "load") {
      const rest = argv.slice(3);
      a.profileRest = rest[0] === "--" ? rest.slice(1) : rest;
      return a;
    }
    if (action === "show" || action === "delete") return a;
    // action === "save": fall through to parse run flags (--mode/--effort/--members/--rounds/--chairman)
    // starting after the name, by letting the normal flag loop run over the remaining argv.
    return parseSaveFlags(a, argv.slice(3));
  }

  let i = 0;
  if (argv[0] === "doctor") { a.command = "doctor"; i = 1; }
  else if (argv[0] === "log") { a.command = "log"; i = 1; }
  else if (argv[0] === "follow") { a.command = "follow"; i = 1; }
  else if (argv[0] === "eval") { a.command = "eval"; i = 1; }
  else if (argv[0] === "mcp") {
    if (argv.some((t) => DIFF_FLAGS.includes(t))) fail(DIFF_ONLY_RUNS);
    if (argv.length > 1) {
      if (argv.length !== 3 || argv[1] !== "--worktree" || !argv[2]) fail("Usage: council mcp [--worktree <dir>]");
      a.mcpWorktree = argv[2];
    }
    a.command = "mcp"; return a;
  }
  else if (argv[0] && (MODES_LIST as readonly string[]).includes(argv[0])) { a.mode = argv[0] as CouncilMode; i = 1; }

  let staged = false;
  const positional: string[] = [];
  for (; i < argv.length; i++) {
    const t = argv[i];
    if (t === "--all") a.doctorAll = true;
    else if (t === "--json") a.json = true;
    else if (t === "--format") {
      const v = argv[++i];
      if (v !== "text" && v !== "pr") fail('--format must be "text" or "pr"');
      a.format = v;
    } else if (t === "--no-save") a.noSave = true;
    else if (t === "--file") {
      const v = argv[++i];
      if (!v || v.startsWith("-")) fail("--file needs a path (write ./-name for a path starting with -)");
      (a.command === "follow" ? a.evidence : a.files).push(v);
    }
    else if (t === "--context-file") {
      const v = argv[++i];
      if (!v || v.startsWith("-")) fail("--context-file needs a path (write ./-name for a path starting with -)");
      (a.command === "follow" ? a.evidence : a.contextFiles).push(v);
    }
    else if (t === "--include-untracked") a.includeUntracked = true;
    else if (t === "--include-preview-text") a.includePreviewText = true;
    else if (t === "--require-fingerprint") {
      const v = argv[++i];
      if (!v || !/^sha256:[0-9a-f]{64}$/.test(v)) fail("--require-fingerprint needs sha256:<64 lowercase hex> (the hash `--preview --json` printed)");
      a.requireFingerprint = v;
    }
    else if (t === "--run") a.runRef = argv[++i];
    else if (t === "--recheck") {
      const v = argv[++i];
      if (!v || v.startsWith("-")) fail("--recheck needs a run id");
      a.recheck = v;
    } else if (t === "--finding") {
      const v = argv[++i];
      if (!v || !FINDING_SPEC.test(v)) fail("--finding must be a number, a comma list like 1,3, or all");
      a.findingSpec = v;
    }
    else if (t === "--questions") a.questionsFile = argv[++i];
    else if (t === "--judge") a.judge = argv[++i];
    else if (t === "--suite") {
      const v = argv[++i];
      if (v !== "questions" && v !== "review") fail('--suite must be "questions" or "review"');
      a.suite = v;
    }
    else if (t === "--fixture") a.fixtures = parseList("--fixture", argv[++i]);
    else if (t === "--arms") {
      const items = parseList("--arms", argv[++i]);
      const bad = items.find((x) => !(REVIEW_ARMS as readonly string[]).includes(x));
      if (bad) fail(`--arms: unknown arm "${bad}"; valid: ${REVIEW_ARMS.join(", ")}`);
      a.arms = REVIEW_ARMS.filter((x) => items.includes(x));
    } else if (t === "--chair" || t === "--solo") {
      const v = argv[++i];
      if (!v || v.startsWith("-")) fail(`${t} needs a member id`);
      a[t === "--chair" ? "chair" : "solo"] = v;
    }
    else if (t === "--dry-run") a.dryRun = true;
    else if (t === "--yes") a.yes = true;
    else if (t === "--diff") {
      a.diff = true;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) { a.diffRefCandidate = { token: next, index: positional.length }; i++; }
    } else if (t === "--staged") { a.diff = true; a.diffSelector = "staged"; staged = true; }
    else if (t === "--base") {
      const v = argv[++i];
      if (!v || v.startsWith("-")) fail("--base needs a ref");
      a.diff = true; a.diffSelector = "base"; a.base = v;
    } else if (t === "--path") {
      const v = argv[++i];
      if (!v || v.startsWith("-")) fail("--path needs a path (write ./-name for a path starting with -)");
      a.paths.push(v);
    } else if (t === "--preview") a.preview = true;
    else if (t === "--mode") {
      const v = argv[++i];
      if (!(MODES_LIST as readonly string[]).includes(v)) fail(`--mode must be one of ${MODES_LIST.join(", ")}`);
      a.mode = v as CouncilMode;
    } else if (t === "--effort") {
      const v = argv[++i];
      if (!(EFFORTS as readonly string[]).includes(v)) fail(`--effort must be one of ${EFFORTS.join(", ")}`);
      a.effort = v as Effort;
    } else if (t === "--rounds") {
      const v = argv[++i];
      if (v === "auto") a.rounds = "auto";
      else {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > MAX_ROUNDS) fail(`--rounds must be "auto" or an integer 0..${MAX_ROUNDS}`);
        a.rounds = n;
      }
      a.roundsGiven = true;
    } else if (t === "--quick") a.quick = true;
    else if (t === "--deadline") a.deadline = parseDeadline(argv[++i]);
    else if (t === "--solo-wall-cap") a.soloWallCap = parseWallCap(t, argv[++i]);
    else if (t === "--full-wall-cap") a.fullWallCap = parseWallCap(t, argv[++i]);
    else if (t === "--strict") a.strict = true;
    else if (t === "--chair-reserve") {
      const v = argv[++i];
      a.chairReserve = /^\d+$/.test(v ?? "") ? Number(v) : NaN; // range is checked once --deadline is known
    } else if (t === "--chairman") {
      const v = argv[++i];
      a.chairman = v === "voted" ? { mode: "voted" } : { mode: "fixed", id: v };
      a.votedGiven = v === "voted";
    } else if (t === "--members") {
      a.members = [...new Set(argv[++i].split(",").map((s) => s.trim()))];
      a.membersGiven = true;
    } else if (t === "--profile") {
      a.profile = argv[++i];
      if (!a.profile || a.profile.startsWith("-")) fail("--profile needs a profile name");
    } else if (t === "--no-profile") a.noProfile = true;
    else if (t === "--search") {
      a.logSearch = argv[++i];
      if (!a.logSearch || a.logSearch.startsWith("--")) fail("--search needs a text");
    } else if (t === "--since") a.logSince = parseSince(argv[++i]);
    else if (t === "--member") {
      const v = argv[++i];
      if (!v || v.startsWith("-")) fail("--member needs a member id");
      a.logMember = v;
    } else if (t === "--limit") {
      const v = argv[++i];
      if (!v || !/^[1-9]\d*$/.test(v)) fail("--limit must be a positive integer");
      a.logLimit = Number(v);
    } else if (/^--./.test(t)) fail(`Unknown flag: ${t}`); // a typo'd flag must not become question text
    else positional.push(t);
  }
  if (a.profile !== undefined && a.noProfile) fail("--profile and --no-profile cannot be used together");
  if ((a.profile !== undefined || a.noProfile) && a.command !== "run" && a.command !== "follow") fail("--profile and --no-profile only apply to runs and follow");
  if (a.command !== "log" && argv.some((t) => LOG_ONLY_FLAGS.includes(t))) fail("--search, --since, --member and --limit only apply to `council log`");
  if (a.command === "log" && positional[0] && (a.logSearch !== undefined || a.logSince || a.logMember !== undefined || a.logLimit !== undefined || a.mode)) {
    fail("log filters cannot be combined with a run id");
  }

  // A run silently ignoring --dry-run would spend for real.
  if (a.command !== "eval" && (a.dryRun || a.yes || a.judge || a.questionsFile)) fail("--dry-run, --yes, --judge and --questions only apply to `council eval`");
  const diffUsed = a.diff || a.paths.length > 0 || a.preview;
  if (a.command !== "run" && diffUsed) fail(DIFF_ONLY_RUNS);
  if (a.suite !== undefined && a.command !== "eval") fail("--suite only applies to `council eval`");
  const reviewEval = a.command === "eval" && a.suite === "review";
  if (!reviewEval && (a.fixtures || a.arms || a.chair !== undefined || a.solo !== undefined || a.soloWallCap !== undefined || a.fullWallCap !== undefined || a.strict)) fail(REVIEW_EVAL_ONLY_MSG);
  if (reviewEval) {
    const arms = a.arms ?? [...REVIEW_ARMS];
    const quickOrFull = arms.includes("quick") || arms.includes("full");
    if (a.chair !== undefined && !quickOrFull) fail("--chair needs the quick or full arm");
    if (a.solo !== undefined && !arms.includes("solo")) fail("--solo needs the solo arm");
    if (a.soloWallCap !== undefined && !arms.includes("solo")) fail("--solo-wall-cap needs the solo arm");
    if (a.fullWallCap !== undefined && !arms.includes("full")) fail("--full-wall-cap needs the full arm");
    if ((a.deadline !== undefined || a.chairReserve !== undefined) && !arms.includes("quick")) fail("--deadline and --chair-reserve need the quick arm");
  }
  if (reviewEval) {
    const flag = REVIEW_EVAL_REJECTED.find((f) => argv.includes(f));
    if (flag) fail(`${flag} is not supported by \`council eval --suite review\` (the arms fix it)`);
  } else {
    if (a.command === "eval" && a.quick) fail("--quick is not supported by eval yet");
    if (a.command === "eval" && a.deadline !== undefined) fail("--deadline is not supported by eval yet");
  }
  if (a.findingSpec !== undefined && a.recheck === undefined) fail("--finding needs --recheck <run-id>");
  if (a.recheck !== undefined) {
    if (a.command !== "run" || a.mode !== "review") fail("--recheck only applies to `council review`");
    if (a.findingSpec === undefined) fail("--recheck needs --finding <n|1,3|all>");
    const flag = RECHECK_REJECTED.find((f) => argv.includes(f));
    if (flag) fail(`${flag} is not supported with --recheck`);
    if (a.format === "pr") fail("--format pr is not supported with --recheck");
    if (positional.length > 0) fail("--recheck takes no question");
    if (a.membersGiven && a.members.length > 1) fail("--recheck takes one member: --members <id>");
  }
  if (a.format === "pr" && a.json) fail("--format pr cannot be combined with --json");
  if (a.format === "pr" && a.preview) fail("--format pr cannot be combined with --preview (no PR comment to render)");
  if (a.json && a.preview && !a.diff) fail("--json cannot be combined with --preview (preview prints text)");
  if (a.preview && a.requireFingerprint !== undefined) fail("--preview cannot be combined with --require-fingerprint (preview first, then run with the hash)");
  if (a.includePreviewText && !(a.preview && a.json)) fail("--include-preview-text needs --preview --json");
  if (a.requireFingerprint !== undefined) {
    if (a.command === "follow") fail("follow reuses the saved snapshot; --require-fingerprint is not allowed");
    if (a.command !== "run" || !a.diff) fail("--require-fingerprint needs --diff, --staged or --base");
  }
  if (a.command === "log" && a.json) {
    if (positional.length !== 1) fail("council log --json needs exactly one run id");
    if (!validateRunId(positional[0])) fail(`invalid run id: ${positional[0]}`);
  }
  if (a.format === "pr" && a.command === "log" && !positional[0]) fail("council log --format pr needs a run id");
  if (staged && a.base !== undefined) fail("--staged and --base cannot be used together");
  if (a.files.length > 0 && (a.diff || a.paths.length > 0)) fail("--file cannot be combined with --diff, --staged, --base or --path (one artifact source)");
  if (a.evidence.length > 0) {
    if (a.evidence.length > MAX_EVIDENCE_REPORTS) fail(`follow takes at most ${MAX_EVIDENCE_REPORTS} evidence reports (--file / --context-file)`);
    if (!a.runRef) fail("evidence needs --run <id>: council follow --run <id> --file <report>");
    if (a.mode !== undefined && a.mode !== "decide") fail("evidence follow-ups run in decide mode; --mode must be decide");
    if (a.format === "pr") fail("--format pr is not supported with evidence (use --json)");
  }
  if (a.contextFiles.length > 0) {
    if (a.files.length > 0) fail("--context-file cannot be combined with --file (attach context to a --diff, --staged or --base run)");
    if (!a.diff) fail("--context-file needs --diff, --staged or --base");
  }
  if (a.includeUntracked) {
    if (a.command === "follow") fail("follow reuses the saved snapshot; --include-untracked is not allowed (start a new run instead)");
    if (a.files.length > 0) fail("--include-untracked cannot be combined with --file");
    if (!a.diff || a.diffSelector === "staged" || a.diffSelector === "base") fail("--include-untracked needs --diff (the worktree), not --staged or --base");
    if (a.paths.length === 0) fail("--include-untracked needs --path <file> (one or more named files)");
    try { validateIncludedPaths(a.paths); } catch (e) { if (e instanceof GitDiffError) fail(`--include-untracked: ${e.message}`); throw e; }
  }
  if (a.paths.length > 0 && !a.diff) fail("--path needs --diff, --staged or --base");
  if (a.preview && !a.diff && a.files.length === 0 && a.recheck === undefined) fail("--preview needs --diff, --staged, --base or --file");
  if (a.command === "log") {
    a.runRef = positional[0]; // optional id to show
  } else {
    a.questionParts = positional;
    a.question = positional.join(" ") || undefined;
  }
  return a;
}

/** Parse the run-flag subset that `profile save` accepts, mutating and returning `a`.
 *  Mirrors the flag handling in parseArgs (mode/effort/members/rounds/chairman). */
function parseSaveFlags(a: Args, rest: string[]): Args {
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (t === "--mode") {
      const v = rest[++i];
      if (!(MODES_LIST as readonly string[]).includes(v)) fail(`--mode must be one of ${MODES_LIST.join(", ")}`);
      a.mode = v as CouncilMode;
    } else if (t === "--effort") {
      const v = rest[++i];
      if (!(EFFORTS as readonly string[]).includes(v)) fail(`--effort must be one of ${EFFORTS.join(", ")}`);
      a.effort = v as Effort;
    } else if (t === "--rounds") {
      const v = rest[++i];
      if (v === "auto") a.rounds = "auto";
      else {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > MAX_ROUNDS) fail(`--rounds must be "auto" or an integer 0..${MAX_ROUNDS}`);
        a.rounds = n;
      }
    } else if (t === "--quick") a.quick = true;
    else if (t === "--deadline") a.deadline = parseDeadline(rest[++i]);
    else if (t === "--chairman") {
      const v = rest[++i];
      a.chairman = v === "voted" ? { mode: "voted" } : { mode: "fixed", id: v };
    } else if (t === "--members") {
      a.members = [...new Set(rest[++i].split(",").map((s) => s.trim()))];
    } else {
      fail(`council profile save: unexpected argument '${t}'`);
    }
  }
  return a;
}
