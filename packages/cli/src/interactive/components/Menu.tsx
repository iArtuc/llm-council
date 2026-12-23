import React from "react";
import { Box, Text } from "ink";
import SelectInput from "ink-select-input";
import { ALL_MEMBERS, EFFORTS, MAX_ROUNDS } from "@council/engine";
import { CouncilSession } from "../session.js";
import { ACCENT, type LogKind } from "../theme.js";

export type MenuTarget = "members" | "mode" | "effort" | "chairman" | "rounds";
export interface MenuItem { label: string; value: string }
export interface MenuModel { title: string; items: MenuItem[]; onSelect: (value: string) => void }
export interface MenuCallbacks { close: () => void; reopen: () => void; log: (text: string, kind?: LogKind) => void }

export function buildMenuModel(target: MenuTarget, session: CouncilSession, cb: MenuCallbacks): MenuModel {
  switch (target) {
    case "mode": {
      const items = ["ask", "critique", "review", "decide"].map((m) => ({ label: m, value: m }));
      return { title: "Select mode:", items, onSelect: (v) => { session.setMode(v as any); cb.log(`mode = ${v}`, "status"); cb.close(); } };
    }
    case "effort": {
      const items = EFFORTS.map((m) => ({ label: m, value: m }));
      return { title: "Select effort:", items, onSelect: (v) => { session.setEffort(v as any); cb.log(`effort = ${v}`, "status"); cb.close(); } };
    }
    case "rounds": {
      const items = ["auto", ...Array.from({ length: MAX_ROUNDS + 1 }, (_, n) => String(n))].map((m) => ({ label: m, value: m }));
      return { title: "Select rounds:", items, onSelect: (v) => { session.setRounds(v === "auto" ? "auto" : Number(v)); cb.log(`rounds = ${v}`, "status"); cb.close(); } };
    }
    case "chairman": {
      const items = [{ label: "voted", value: "voted" }, ...ALL_MEMBERS.map((m) => ({ label: m, value: m }))];
      return { title: "Select chairman:", items, onSelect: (v) => { session.setChairman(v === "voted" ? { mode: "voted" } : { mode: "fixed", id: v }); cb.log(`chairman = ${v}`, "status"); cb.close(); } };
    }
    case "members": {
      const current = new Set(session.config.members);
      const items = [
        ...ALL_MEMBERS.map((m) => ({ label: `${current.has(m) ? "[x]" : "[ ]"} ${m}`, value: m })),
        { label: "✓ done", value: "__done__" },
      ];
      return {
        title: 'Toggle members (Enter toggles; "done" to finish):',
        items,
        onSelect: (v) => {
          if (v === "__done__") { cb.log(`members = ${[...current].join(", ")}`, "status"); cb.close(); return; }
          if (current.has(v)) current.delete(v); else current.add(v);
          session.setMembers([...current]);
          cb.reopen();
        },
      };
    }
  }
}

function Indicator({ isSelected }: { isSelected?: boolean }) {
  return <Text color={ACCENT}>{isSelected ? "❯ " : "  "}</Text>;
}

export function Menu({ target, session, cb }: { target: MenuTarget; session: CouncilSession; cb: MenuCallbacks }) {
  const model = buildMenuModel(target, session, cb);
  return (
    <Box flexDirection="column">
      <Text color={ACCENT}>{model.title}</Text>
      <SelectInput items={model.items} indicatorComponent={Indicator} onSelect={(i) => model.onSelect(i.value)} />
    </Box>
  );
}
