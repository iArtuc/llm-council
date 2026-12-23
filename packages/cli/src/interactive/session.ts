import {
  CANCELLED_ERROR, ChairmanSetting, CouncilEvent, CouncilMode, CouncilOptions, DEFAULTS, Effort,
  MAX_ARTIFACT_CHARS, MODE_DEFAULT_EFFORT, MemberId, RoundsSetting, RunRecord, Transcript,
  buildRunRecord, composeFollowupArtifact, validateArtifactSize,
} from "@council/engine";

export interface SessionConfig {
  members: string[]; mode: CouncilMode; effort: Effort;
  chairman: ChairmanSetting; rounds: RoundsSetting;
}
export interface DoctorLike { memberId: string; ok: boolean; version?: string; error?: string }
export interface SessionDeps {
  runCouncil: (opts: CouncilOptions) => AsyncIterable<CouncilEvent>;
  buildRoster: (ids: string[], effort: Effort) => CouncilOptions["members"];
  doctor: (ids: MemberId[], opts?: { signal?: AbortSignal }) => Promise<DoctorLike[]>;
  saveRun: (rec: RunRecord) => Promise<{ jsonPath: string }>;
  readFile: (path: string) => string;
  now: () => string;
  makeRunId: () => string;
  /** Workspace policy gate: a message refuses the run (checked on every submission); null allows it. */
  policyGate?: () => Promise<string | null>;
}
export interface SaveOutcome { saved: boolean; jsonPath?: string; error?: string }

export class CouncilSession {
  config: SessionConfig;
  lastSave: SaveOutcome | null = null;
  private parent: RunRecord | null = null;
  private pendingArtifact: string | null = null;
  private saveEnabled = true;
  private controller: AbortController | null = null;

  constructor(private deps: SessionDeps, initial?: Partial<SessionConfig>) {
    this.config = {
      members: [...DEFAULTS.members],
      mode: "ask",
      effort: MODE_DEFAULT_EFFORT["ask"],
      chairman: DEFAULTS.chairman,
      rounds: DEFAULTS.rounds,
      ...initial,
    };
  }

  setMembers(ids: string[]): void { this.config.members = [...new Set(ids)]; }
  setMode(m: CouncilMode): void { this.config.mode = m; }
  setEffort(e: Effort): void { this.config.effort = e; }
  setChairman(c: ChairmanSetting): void { this.config.chairman = c; }
  setRounds(r: RoundsSetting): void { this.config.rounds = r; }
  setSave(on: boolean): void { this.saveEnabled = on; }
  clear(): void { this.parent = null; this.pendingArtifact = null; }
  get hasParent(): boolean { return this.parent !== null; }

  attachFile(path: string): void {
    const content = this.deps.readFile(path);
    validateArtifactSize(content, MAX_ARTIFACT_CHARS); // throws on oversize
    this.pendingArtifact = content;
  }

  abort(): void { this.controller?.abort(); }

  async precheck(): Promise<{ usable: string[]; error?: string; cancelled?: boolean }> {
    // abort() must also work while the doctor probe runs, before submit() starts the run.
    const controller = (this.controller = new AbortController());
    if (this.deps.policyGate) { // only await when set: abort() must still reach the probe below
      const refusal = await this.deps.policyGate();
      if (refusal) return { usable: [], error: refusal };
    }
    const results = await this.deps.doctor(this.config.members, { signal: controller.signal });
    const usable = results.filter((r) => r.ok).map((r) => r.memberId);
    if (controller.signal.aborted) return { usable, error: "cancelled", cancelled: true };
    if (usable.length < 2) {
      return { usable, error: `Need at least 2 working CLIs; available: ${usable.join(", ") || "none"}` };
    }
    return { usable };
  }

  async *submit(question: string, usableIds: string[]): AsyncIterable<CouncilEvent> {
    const usedFile = this.pendingArtifact !== null;
    const artifact = usedFile
      ? this.pendingArtifact!
      : this.parent
        ? composeFollowupArtifact(this.parent)
        : undefined;
    const parentRunId = usedFile ? undefined : this.parent?.runId;

    this.controller = new AbortController();
    this.lastSave = null;

    const events = this.deps.runCouncil({
      question, mode: this.config.mode, artifact,
      members: this.deps.buildRoster(usableIds, this.config.effort),
      rounds: this.config.rounds, chairman: this.config.chairman,
      timeoutMs: DEFAULTS.timeoutMs, runId: this.deps.makeRunId(), signal: this.controller.signal,
    });

    let transcript: Transcript | null = null;
    for await (const e of events) {
      if (e.type === "done") transcript = e.transcript;
      yield e;
    }

    this.pendingArtifact = null; // consumed (next-turn-only), used or not

    if (!transcript) return;
    const cancelled = transcript.verdict === null && transcript.error === CANCELLED_ERROR;
    if (cancelled) return; // never chain or save a cancelled run

    const rec = buildRunRecord(transcript, {
      timestamp: this.deps.now(), mode: this.config.mode, effort: this.config.effort,
      members: usableIds, artifact, parentRunId,
    });
    this.parent = rec; // chain in memory regardless of the save toggle

    if (!this.saveEnabled) { this.lastSave = { saved: false }; return; }
    try {
      const { jsonPath } = await this.deps.saveRun(rec);
      this.lastSave = { saved: true, jsonPath };
    } catch (e) {
      this.lastSave = { saved: false, error: (e as Error).message };
    }
  }
}
