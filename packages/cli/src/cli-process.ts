// The shared tail of a CLI entry: turn main()'s promise into the process exit.
// process.exit on failure: an unread stdin pipe would otherwise keep the process alive.
// Exit only once stdout/stderr have flushed, so piped output is never cut short.
const flushThenExit = (code: number) =>
  process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));

export function exitWhenDone(done: Promise<number | void>): void {
  done.then((code) => { if (code) flushThenExit(code); }).catch((err) => { console.error(err); process.exit(1); });
}
