<p align="center">
  <img src="docs/assets/hero.svg" width="860" alt="A real run: asked “SQLite or Postgres for a small web app?”, Claude says Postgres, Codex and Gemini say SQLite. They rank each other blind. The verdict is to start with SQLite with tested backups, and it keeps the dissent that managed Postgres avoids a later migration.">
</p>

# LLM Council

**Ask several AIs the same question, let them judge each other, and get one answer that still tells you where they disagreed.**

It uses the AI tools you already have: Claude, Codex and Gemini through your own subscriptions, plus free local models through Ollama. No API keys.

[Quick start](#quick-start) · [How it works](#how-it-works) · [Is it better than one AI?](#is-it-better-than-one-ai) · [Guides](#guides)

## Why

One AI sounds just as sure when it's wrong. Asking three and comparing the answers yourself works, but it's slow. The council does it for you, usually within a few minutes.

- **Decide:** "Should we do X or Y?" You get a recommendation, and what would change it.
- **Review code:** point it at your Git changes. You get bugs listed by file and line.
- **Challenge a plan:** give it a document. You get the weak spots.

This is the verdict from the run pictured above. It took 31 seconds:

<p align="center">
  <img src="docs/assets/verdict.png" width="700" alt="The verdict on the web page: a recommendation to start with SQLite, the deciding constraint, the evidence that would change it, the points of contention and the dissent.">
</p>

Claude wrote that verdict even though its own first answer was Postgres.

## How it works

<p align="center">
  <img src="docs/assets/how-it-works.svg" width="860" alt="Four steps. 1 Answer: every model answers on its own. 2 Rank: they score each other with names hidden. 3 Debate: only if they disagree, or when you ask for it. 4 Decide: a chair writes one answer and keeps the dissent.">
</p>

To keep it fair, no model can score its own answer, and the chair doesn't see who wrote what. Ranking needs at least three models.

## Quick start

You need [Node 24+](https://nodejs.org), [pnpm](https://pnpm.io) and at least one of the models below.

```bash
git clone https://github.com/iArtuc/llm-council.git
cd llm-council
pnpm install

pnpm council doctor                                  # which models are ready?
pnpm council "SQLite or Postgres for a small app?"   # ask the council
pnpm council --help                                  # see what else it can do
```

Models that aren't installed are skipped.

| Model | What you need | Cost |
|---|---|---|
| Claude | the `claude` CLI, signed in | your subscription |
| Codex | the `codex` CLI, signed in | your subscription |
| Gemini | the `agy` CLI (Google Antigravity), signed in | your subscription |
| Qwen, DeepSeek, Gemma | [Ollama](https://ollama.com) with the model downloaded | free, runs on your computer |

## Everyday commands

```bash
# make a decision
pnpm council decide "Rewrite the importer, or patch it?"

# challenge a plan
pnpm council critique --file plan.md

# review your current Git changes with one model: quick
pnpm council review --diff --members claude --effort low

# review a risky change with the full council
pnpm council review --diff --members claude,codex,gemini --effort low

# after fixing, check whether the findings are gone
pnpm council review --recheck <run-id> --finding all
```

To use it on another project, run `pnpm --dir <path-to-llm-council> council ...` from that project's folder.

## Four ways to use it

| | Start it with | Good for |
|---|---|---|
| **Terminal** | `pnpm council "..."` | everything, including code review |
| **Interactive** | `pnpm council` | picking models and settings from menus |
| **Web page** | `pnpm web`, then open `localhost:4000` | watching the answers come in |
| **Claude Code** | `/council review` | a second opinion while you work ([setup](docs/claude-code.md)) |

## Is it better than one AI?

In our test on real code changes, yes. It's also slower, and far from perfect.

<p align="center">
  <img src="docs/assets/results.svg" width="860" alt="Known bugs found in 12 real code changes, one test run at low effort. Council of three: 5 of 13, 79 seconds per change. Claude alone: 1 of 13, 21 seconds per change.">
</p>

- Neither raised a false alarm on the four changes with no known bugs.
- The council made 84 model calls and Claude alone made 12, so it uses more of your quota.
- On small, easy changes, one model did just as well.

**Our advice:** use one model for small changes and the council for risky ones. This was a single run on this project's own code, so treat it as a hint, not proof. You can [run the test yourself](docs/evals.md).

## Good to know

- **Privacy:** your question and files go to every hosted model you pick. For sensitive work, use only local models. You can also [make that a rule for a project](docs/setup.md#workspace-policy).
- **History:** terminal runs are saved on your computer in `~/.council`. Add `--no-save` to skip that.
- **Size limit:** one review can hold 24,000 characters. For a bigger change, pick files with `--path`.
- **It can be wrong:** treat the answer as a well-argued second opinion.

## Guides

| Guide | What's in it |
|---|---|
| [Command line](docs/cli.md) | every command and option, saved history, follow-ups, profiles |
| [Models, privacy and policies](docs/setup.md) | choosing models, keeping a project local, what each surface can do |
| [Claude Code and MCP](docs/claude-code.md) | using the council from inside your editor |
| [Evals](docs/evals.md) | how we test it, and how to run the tests |
| [Architecture](ARCHITECTURE.md) | how it's built, and why |

## Contributing

```bash
pnpm test                    # fast, never calls a real model
pnpm -r exec tsc --noEmit    # type check
```

## License

[MIT](LICENSE). Inspired by [karpathy/llm-council](https://github.com/karpathy/llm-council).
