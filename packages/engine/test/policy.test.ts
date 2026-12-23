import { describe, it, expect } from "vitest";
import { applyPolicy, LOCAL_ONLY_MEMBERS } from "../src/policy.js";

const local = { version: 1 as const, workspace: "/w", localOnly: true, noSave: false };
const noSave = { version: 1 as const, workspace: "/w", localOnly: false, noSave: true };

describe("applyPolicy", () => {
  it("local-only keeps local members, votes the chair, reports what it dropped", () => {
    const r = applyPolicy(local, { members: ["claude", "codex", "local-qwen"], chairman: { mode: "fixed", id: "claude" }, noSave: false });
    expect(r).toEqual({ members: ["local-qwen"], chairman: { mode: "voted" }, noSave: false, dropped: ["claude", "codex"] });
    expect(LOCAL_ONLY_MEMBERS).toEqual(["local-qwen", "local-deepseek", "local-gemma"]);
  });
  it("keeps a fixed chair that is local", () => {
    const r = applyPolicy(local, { members: ["local-qwen", "local-gemma"], chairman: { mode: "fixed", id: "local-gemma" }, noSave: false });
    expect(r).toMatchObject({ chairman: { mode: "fixed", id: "local-gemma" }, dropped: [] });
  });
  it("an empty local roster is an error", () => {
    expect(applyPolicy(local, { members: ["claude"], chairman: { mode: "voted" }, noSave: false }))
      .toEqual({ error: "Workspace policy requires at least one local Ollama member" });
  });
  it("no-save alone keeps members and chair and forces noSave", () => {
    const r = applyPolicy(noSave, { members: ["claude", "codex"], chairman: { mode: "fixed", id: "claude" }, noSave: false });
    expect(r).toEqual({ members: ["claude", "codex"], chairman: { mode: "fixed", id: "claude" }, noSave: true, dropped: [] });
  });
});
