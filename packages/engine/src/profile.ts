import { CouncilMode, Effort, RoundsSetting, ChairmanSetting } from "./types.js";

/** A saved CLI configuration. Every field except name/savedAt is optional;
 *  a missing field means "not specified → the CLI/engine default applies". */
export interface Profile {
  name: string;
  savedAt: string; // ISO 8601
  mode?: CouncilMode;
  effort?: Effort;
  members?: string[];
  rounds?: RoundsSetting;
  chairman?: ChairmanSetting;
  quick?: boolean;
  deadline?: number; // seconds
}

const NAME_RE = /^[a-z0-9_-]+$/;

/** Profile names are lowercase alphanumeric + hyphen/underscore, and path-safe. */
export function validateProfileName(name: string): boolean {
  return typeof name === "string" && name.length > 0 && name !== "." && name !== ".."
    && NAME_RE.test(name) && !name.includes("/");
}

/** Structural guard for JSON loaded off disk: required fields, the name shape, and the
 *  type of each optional field present (values are re-validated when parsed as flags). */
export function isValidProfile(o: unknown): o is Profile {
  const p = o as Profile;
  const c = p?.chairman as { mode?: unknown; id?: unknown } | undefined;
  return !!p && typeof p === "object"
    && typeof p.name === "string" && validateProfileName(p.name)
    && typeof p.savedAt === "string"
    && (p.mode === undefined || typeof p.mode === "string")
    && (p.effort === undefined || typeof p.effort === "string")
    && (p.members === undefined || (Array.isArray(p.members) && p.members.every((m) => typeof m === "string")))
    && (p.rounds === undefined || p.rounds === "auto" || Number.isInteger(p.rounds))
    && (c === undefined || (!!c && (c.mode === "voted" || (c.mode === "fixed" && typeof c.id === "string"))))
    && (p.quick === undefined || typeof p.quick === "boolean")
    && (p.deadline === undefined || typeof p.deadline === "number");
}
