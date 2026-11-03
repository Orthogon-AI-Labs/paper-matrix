# Case study: sorting with a local open-source model

PaperMatrix is a tool, and you choose the agent and model. This page shows one fully local setup: Qwen running in Ollama on a Mac. Nothing leaves the machine, neither files nor page text. The model costs nothing to run.

## Setup

- Hardware: Apple M4 Max, 64 GB memory.
- Model: Ollama 0.17.7 serving `qwen3.5:27b` (Q4_K_M, about 17 GB).
- Agent: Claude Code pointed at Ollama, which accepts the same API. Page images are off, so the agent works from text and OCR.

```bash
ANTHROPIC_BASE_URL=http://localhost:11434 ANTHROPIC_AUTH_TOKEN=ollama MAX_THINKING_TOKENS=0 \
  claude --model qwen3.5:27b
```

Then add the PaperMatrix MCP server as usual (see the README). Any other MCP client that talks to a local model should work too; we have only tried this one.

## Results

These use the same hard test set as the README table: mostly scans, with joint accounts, nameless continuation pages and look-alike document types.

| Model | Cases | Right / wrong / unsorted | Time per case |
|---|---|---|---|
| `qwen3.5:27b`, reasoning off | 1 dev case (19 pages) | 19 / 0 / 0 | 20 min |
| `qwen3.5:27b`, reasoning off | 10 held-out cases | _running_ | |
| `qwen3.5:27b`, reasoning on | 1 dev case | 4 / 0 / 15 (ran out of 20 min) | over 20 min |
| `qwen3-coder:30b` | 1 dev case | 5 / 14 / 0 | 3.5 min |
| Haiku-class model, hosted, for comparison | 10 dev cases | 98.6% / 0% / 1.4% | about 1.5 min |

## What we learned

- A general 27B model sorted as well as a hosted model on this case, just more slowly. Run it while you do something else.
- Turn reasoning off (`MAX_THINKING_TOKENS=0`). With reasoning on, the model wrote long reasoning on every step and was much slower without doing better.
- Not every model suits the task. `qwen3-coder:30b` was fast but labelled whole files at once without splitting them, which put most pages in the wrong cell. Check a new model on a few files you know before trusting it.
- Whatever the model, look at the unsorted pages after a run (`papermatrix list`) and confirm suggestions before exporting. Export refuses unconfirmed suggestions by default.

To repeat this: `pnpm eval:agent --set hard --split heldout --cases 10 --concurrency 1 --timeout 75 --model qwen3.5:27b`, run with the same environment variables as above.
