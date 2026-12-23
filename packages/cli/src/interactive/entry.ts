/** Bare `council` on an interactive terminal launches the TUI; everything else
 *  (any arg, or piped stdin) keeps the existing one-shot behavior. */
export function shouldRunInteractive(rawArgs: string[], isTTY: boolean): boolean {
  return rawArgs.length === 0 && isTTY;
}
