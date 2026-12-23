/** `council --help`, `council help`, `council <command> --help`. A question may contain the word "help", so only a lone `help` counts. */
export function wantsHelp(argv: string[]): boolean {
  const end = argv.indexOf("--"); // what follows is question text
  const args = end < 0 ? argv : argv.slice(0, end);
  return args.includes("--help") || args[0] === "-h" || (args.length === 2 && args[1] === "-h") || (argv.length === 1 && argv[0] === "help");
}

export const HELP = `LLM Council: ask several AIs, get one answer that keeps the disagreements.

Ask
  pnpm council "question"                      ask all your models
  pnpm council decide "X or Y?"                get a recommendation
  pnpm council critique --file plan.md         find the weak spots in a file
  pnpm council review --diff                   review your current Git changes
  pnpm council                                 pick everything from menus

After a run
  pnpm council log [run-id]                    list saved runs, or show one
  pnpm council follow "what about cost?"       continue from the last run
  pnpm council review --recheck <run-id> --finding all
                                               check whether findings are fixed

Setup
  pnpm council doctor                          which models are ready?
  pnpm council profile save|list|load|delete   save your favourite settings
  pnpm council workspace policy --local-only   keep this project off hosted models
  pnpm council mcp                             serve the council to an MCP client
  pnpm council eval --dry-run                  try the tests that compare models
  pnpm web                                     open the web page

Common options
  --members claude,codex,gemini,local-qwen     who takes part
  --effort low|medium|high|xhigh|max           how hard they think
  --rounds auto|0..5                           debate rounds
  --quick                                      one fast pass, no ranking
  --preview                                    with --diff or --file: show what would be sent
  --no-save                                    keep the run out of your history
  --json                                       print the result as JSON

Every option: docs/cli.md`;
