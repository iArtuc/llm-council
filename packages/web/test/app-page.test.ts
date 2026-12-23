import { describe, it, expect, vi, afterEach } from "vitest";

/** Just enough DOM for app.js: elements remember their children per selector and what was appended. */
function el(): any {
  const kids = new Map<string, any>();
  const e: any = {
    className: "", innerHTML: "", textContent: "", value: "", hidden: false, disabled: false, checked: true, appended: [] as any[],
    classList: { add() {}, remove() {}, toggle() {} },
    querySelector: (s: string) => kids.get(s) ?? kids.set(s, el()).get(s),
    querySelectorAll: () => [{ value: "claude", checked: true }],
    appendChild: (c: any) => (e.appended.push(c), c), append() {}, replaceChildren() {}, remove() {}, addEventListener() {}, setAttribute() {},
  };
  return e;
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("the page during ranking", () => {
  it("a ranked member ends as done, and its ballot text never reaches its answer card", async () => {
    vi.useFakeTimers();
    const byId = new Map<string, any>();
    const get = (id: string) => byId.get(id) ?? byId.set(id, el()).get(id);
    let stream: any;
    vi.stubGlobal("document", { getElementById: get, createElement: el, createTextNode: (t: string) => ({ text: t }), querySelectorAll: () => [{ value: "claude", checked: true }], addEventListener() {} });
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("EventSource", class { constructor() { stream = this; } close() {} });
    vi.stubGlobal("fetch", async (u: string) => ({ ok: true, status: 200, json: async () => [], text: async () => JSON.stringify(String(u).includes("members") ? [] : { runId: "r1", skippedMembers: [] }) }));
    // @ts-expect-error plain browser JS module, no types
    await import("../public/app.js");
    await vi.advanceTimersByTimeAsync(0);
    get("go").onclick();
    await vi.advanceTimersByTimeAsync(0);
    let id = 0;
    const send = (ev: object) => stream.onmessage({ lastEventId: String(++id), data: JSON.stringify(ev) });
    const m = { memberId: "claude" };
    send({ type: "stage_start", stage: "answer", members: ["claude"] });
    send({ type: "member_start", stage: "answer", ...m });
    send({ type: "member_answer", stage: "answer", ...m, text: "Use SQLite." });
    const card = get("panels").appended.at(-1);
    const status = card.querySelector(".status"), body = card.querySelector(".card-body");
    expect(status.className).toBe("status done");
    send({ type: "member_start", stage: "rank", ...m });
    expect(status.className).toBe("status running");
    send({ type: "member_chunk", stage: "rank", ...m, text: '{"ranking":["A"]}' });
    expect(body.innerHTML).toContain("Use SQLite.");
    send({ type: "member_answer", stage: "rank", ...m, text: '{"ranking":["A"]}' });
    send({ type: "done", status: "completed", transcript: { outcome: "council_verdict", verdict: "v" } });
    expect(status).toMatchObject({ className: "status done", innerHTML: "done" });
    expect(body.innerHTML).toContain("Use SQLite.");
  });
});
