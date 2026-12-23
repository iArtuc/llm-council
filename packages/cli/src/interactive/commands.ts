export type SlashAction =
  | { kind: "menu"; target: "members" | "mode" | "effort" | "chairman" | "rounds" }
  | { kind: "file"; path: string }
  | { kind: "clear" }
  | { kind: "doctor" }
  | { kind: "log"; id?: string }
  | { kind: "save"; enabled: boolean }
  | { kind: "help" }
  | { kind: "exit" }
  | { kind: "unknown"; input: string };

const MENU_TARGETS = ["members", "mode", "effort", "chairman", "rounds"] as const;

export function parseSlash(input: string): SlashAction | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) return null;

  const [cmd, ...rest] = trimmed.split(/\s+/);
  const arg = rest.join(" ").trim();
  const name = cmd.slice(1); // drop leading "/"

  if ((MENU_TARGETS as readonly string[]).includes(name)) {
    return { kind: "menu", target: name as (typeof MENU_TARGETS)[number] };
  }
  switch (name) {
    case "file":
      return arg ? { kind: "file", path: arg } : { kind: "unknown", input: trimmed };
    case "clear": return { kind: "clear" };
    case "doctor": return { kind: "doctor" };
    case "log": return arg ? { kind: "log", id: arg } : { kind: "log" };
    case "save": return { kind: "save", enabled: true };
    case "no-save": return { kind: "save", enabled: false };
    case "help": return { kind: "help" };
    case "exit": return { kind: "exit" };
    default: return { kind: "unknown", input: trimmed };
  }
}
