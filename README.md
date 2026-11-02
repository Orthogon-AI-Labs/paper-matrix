# PaperMatrix

Sort the pages of a pile of PDFs into a grid of **who** (people) × **what** (document types), then export clean, ordered PDFs. Everything runs on your machine.

Built for agents first: one TypeScript core with two front ends, an MCP server and a CLI.

## Privacy

- Your files stay on your machine. PaperMatrix makes no network calls, including for OCR and rendering; the test suite blocks the network to prove it.
- **But anything an agent reads goes to that agent's model.** If an AI agent reads page text (the `text` tool or `papermatrix text`) or looks at a page (`render_page`), that text or image is sent to whatever model the agent uses. Choose your agent with that in mind.

## Scanned pages

Most real paperwork is scans and phone photos with no text layer. Two things help:

- **Rendering** (`render-page`, MCP `render_page`) draws a page as a PNG, so you or a vision-capable agent can look at it. It uses `@napi-rs/canvas`, which `pdfjs-dist` already installs as an optional dependency.
- **OCR** reads image-only pages on your machine, so `text` and `suggest-labels` work on scans. It is optional (about 56 MB, WebAssembly, no platform binaries):

  ```bash
  npm install papermatrix tesseract.js-core@7 @tesseract.js-data/eng@1
  ```

  OCR runs when a folder is opened and when an unread scan is first read; results are cached in `.papermatrix-ocr.json`. Each OCR line comes back marked with its confidence, e.g. `[ocr 0.93] Account holder: Ana Ruiz`. Sideways and upside-down scans are detected and turned upright. Language data is read from the installed package, never downloaded. `PAPERMATRIX_OCR=off` turns OCR off. English only for now.

## Quick start

Needs Node 24+. Not on npm yet; from this repo run `pnpm install && pnpm build`, then use `node dist/cli.js` where it says `papermatrix`.

```bash
cd ~/applications/unit-4b          # a folder of PDFs
papermatrix open                   # index the PDFs; each file starts as one unsorted document
papermatrix set-people "Ana Ruiz:tenant" "Ben Okafor:guarantor"
papermatrix set-doc-types --starter rentals     # or mortgage, immigration
papermatrix list --by documents                 # see document ids (d1, d2, ...)
papermatrix split --doc d2 --at bundle.pdf#3    # one file holds several documents
papermatrix order-by-page-number                # fix shuffled pages using printed page numbers
papermatrix suggest-labels                      # free, local: names and keywords; suggestions only
papermatrix assign --pages lease.pdf --owner "Ana Ruiz" --type Lease --by person
papermatrix confirm --all                       # accept the suggestions you have checked
papermatrix check                               # what is unsorted, unconfirmed or missing
papermatrix export --per-person                 # papermatrix-export/ana-ruiz.pdf, ben-okafor.pdf
```

Add `--json` to any command for machine-readable output (`{"ok":true,"result":...}` or `{"ok":false,"error":{"code","message"}}`). Any command also takes `--input '<json>'`. `papermatrix help` lists every operation.

## Use with agents (MCP)

`papermatrix mcp` runs an MCP server over stdio. It has one tool per operation (`open`, `set_people`, `set_doc_types`, `list`, `text`, `render_page`, `suggest_labels`, `label`, `confirm`, `split`, `join`, `move`, `reorder`, `order_by_page_number`, `exclude`, `restore`, `check`, `export`, `undo`). `render_page` returns the page as an image the agent can see.

- `--root <folder>` (repeatable): the only folders the tools may touch. Paths outside them, including through symlinks, are refused.
- `--dir <folder>`: the default workspace, so calls can leave out `dir`. If you give no `--root`, `--dir` is the root.
- Labels made through MCP are always recorded as `agent` suggestions. A person confirms them (ask your agent to call `confirm` once you have checked).

**Claude Code**

```bash
claude mcp add papermatrix -- npx -y papermatrix mcp --root ~/Documents/applications
# with OCR for scans:
claude mcp add papermatrix -- npx -y -p papermatrix -p tesseract.js-core@7 -p @tesseract.js-data/eng@1 papermatrix mcp --root ~/Documents/applications
```

**Claude Desktop** (`claude_desktop_config.json`), and any other MCP client that starts stdio servers:

```json
{
  "mcpServers": {
    "papermatrix": {
      "command": "npx",
      "args": ["-y", "papermatrix", "mcp", "--root", "/Users/you/Documents/applications"]
    }
  }
}
```

Until it is on npm, use `"command": "node"` with `"args": ["/path/to/papermatrix/dist/cli.js", "mcp", "--root", "..."]` after `pnpm build`.

**Privacy:** the server makes no network calls and never moves your files; OCR and rendering run locally. But page text and page images that your agent reads (`text`, `render_page`) are sent to the agent's model provider, like anything else you show that agent.

## How it works

- State lives in `.papermatrix.json` next to the PDFs: sources (with SHA-256), pages, people, document types, documents, order and undo history. It is versioned (`papermatrix/1`) and validated on every load.
- Pages are named `file.pdf#3` (ranges: `file.pdf#3-5`). Documents are named `d1`, `d2`, ...
- Every label records who made it (`person`, `agent` or `rule`), a confidence, and whether it is confirmed. Agent and rule labels are suggestions until confirmed. Labels default to `agent`; pass `--by person` when a human decides.
- A document missing an owner or a type is **Unsorted**. Nothing is guessed into a cell: if two people are named on a page, no owner is suggested.
- Export order: people in list order, then document types in list order, then documents in order. Unsorted documents and excluded pages are left out. Export refuses unconfirmed suggestions unless `--allow-suggested`, and refuses if a source file changed since it was opened.
- `undo` steps back one change (last 50 kept).

Not yet: OCR languages other than English, and the website.

## Develop

```bash
pnpm install
pnpm test     # typecheck + tests; synthetic PDFs with made-up people, network blocked
pnpm build    # compile to dist/
pnpm bench:ocr                          # OCR accuracy and speed on 30 scan-like pages
pnpm eval:agent --set hard --split dev --cases 3 --model claude-sonnet-5-5   # agent test via MCP
```

The agent test is not part of `pnpm test`. It needs a signed-in `claude` CLI, costs model usage, and scores each page as right, wrong (in the wrong cell, the worse outcome) or left unsorted. Cases use made-up people. `--set hard` (default) is mostly scans: noise, skew, blur, sideways pages and phone shots, mixed with born-digital pages, plus joint accounts, nameless continuation pages, nicknames, misspelled names, look-alike types (W-2/1099, pay stub/offer letter, lease/renewal), duplicates and pages that belong to nobody. The harness opens the folder and sets people and types; the agent sorts. `--split heldout` uses separate seeds and prints only totals. `--set basic` is the earlier clean-text set.

Last run (2026-11-02, hard set). Held-out: 10 cases (434 pages), 2 runs per case; dev: 10 cases (220 pages).

| Model | Dev right / wrong / unsorted | Held-out right / wrong / unsorted | Cost per run |
|---|---|---|---|
| claude-opus-5-5 | 99.1% / 0% / 0.9% (10 runs) | 99.1% / 0% / 0.9% (20 runs) | $0.27 |
| claude-sonnet-5-5 | 100% / 0% / 0% (10 runs) | 99.5% / 0% / 0.5% (20 runs) | $0.11 |
| claude-haiku-5-5 | 99.2% / 0% / 0.8% (30 runs) | 94.5% / 0% / 5.5% (20 runs) | $0.01 |

**Which model:** any of the three works. Haiku costs about a tenth of Sonnet and put no page in the wrong cell, but it leaves more pages unsorted (5.5% on held-out), mostly unnamed continuation pages such as a statement's page 2 scanned before page 1. Check the Unsorted column with `check` after a Haiku run, or use Sonnet if you want fewer pages left to sort by hand.

The free local rules alone (`suggest_labels` with OCR) placed 19% right and 12% wrong on held-out. OCR bench: 0.4% character error rate, 29 of 30 names read exactly, about 1.8 s per page.

MIT licence.
