/** Exit codes follow the shell convention 128 + signal number. */
const STOP_SIGNALS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;

/** Members run in their own process groups, so a terminal Ctrl-C (or the SIGHUP of a
 *  closed terminal) never reaches them: abort the run (which kills them) on the first
 *  signal and leave its exit code set, hard-exit on the second (spawn.ts's exit hook
 *  SIGKILLs any survivors). Returns a function that removes the handlers. */
export function installStopHandlers(controller: AbortController): () => void {
  const onStop = (sig: NodeJS.Signals) => {
    const code = STOP_SIGNALS[sig as keyof typeof STOP_SIGNALS] ?? 1;
    if (controller.signal.aborted) process.exit(code);
    process.exitCode = code;
    controller.abort();
  };
  for (const sig of Object.keys(STOP_SIGNALS)) process.on(sig, onStop);
  return () => { for (const sig of Object.keys(STOP_SIGNALS)) process.off(sig, onStop); };
}
