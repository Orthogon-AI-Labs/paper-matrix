# PaperMatrix

Sort the pages of a pile of PDFs into a grid of **who** (people) × **what** (document types), then export clean, ordered PDFs. Everything runs on your computer: your files are never uploaded.

## Use it in your browser

There is no hosted copy yet: [run the website yourself](#run-the-website-yourself) (two commands), then drop in PDFs or choose a folder. Say who the paperwork is for and which documents you expect, drag each page to the right cell (or press **Suggest labels**), confirm, and download the ordered PDFs. **Try a sample** shows a made-up rental application.

- **Nothing leaves your computer.** PDFs are read in the browser; scanned pages are read by Tesseract, running in the page. The site has no server to upload to, loads only its own files (no CDN), and its security policy blocks connections to any other address. An automated test loads the site in Chrome, sorts a sample and checks that zero requests went anywhere else.
- **Saving your work.** In Chrome and Edge, choose a folder: your work (`.papermatrix.json`) and exports are saved there as you go, and the CLI and agents see the same work. In Safari and Firefox, work stays in the tab: **Save progress** downloads it and **Open saved work** carries on later. The page always says which one you are in.
- **Install it as an app.** Chrome and Edge offer **Install** in the address bar; in Safari on a Mac, choose **File › Add to Dock**. It opens in its own window and works offline: the site keeps a copy of its own files (and nothing else) in the browser. When the site changes, the app downloads the new version in the background and shows **Reload to update**.

## With Claude Desktop: one click

Build `papermatrix-<platform>.mcpb` with `pnpm build:mcpb` (there is no download yet), install it by opening it with Claude Desktop, and pick your folder of PDFs. Then ask Claude to sort it. Say *open the review page* when you want to check its work yourself: Claude opens the same grid in your browser (the `open_review` tool), and your corrections count as confirmed. Claude can touch only the folder you picked, and gets page text, not page pictures.

The MCP server works with any agent, including open-source models running on your own machine: see [For developers](#for-developers).

## Privacy

- Your files stay on your machine. PaperMatrix makes no network calls, including for OCR and rendering; the test suite blocks the network to prove it.
- **But anything an agent reads goes to that agent's model.** If an AI agent reads page text (the `text` tool or `papermatrix text`), that text is sent to whatever model the agent uses. Choose your agent with that in mind; a model running on your own machine keeps everything local.
- **Page images are off unless you turn them on.** By default the MCP server gives the agent text only. Start it with `--images` to add `render_page`, which sends page pictures to the model. Without it, the agent names pages it could not read, and you can look at them yourself with `papermatrix render-page`.

## Scanned pages

Most real paperwork is scans and phone photos with no text layer. Two things help:

- **Rendering** (`render-page`, MCP `render_page` with `--images`) draws a page as a PNG, so you or a vision-capable agent can look at it. It uses `@napi-rs/canvas`.
- **OCR** reads image-only pages on your machine, so `text` and `suggest-labels` work on scans. It is included: Tesseract compiled to WebAssembly, with English data (about 56 MB of the install, no platform binaries). OCR runs when a folder is opened and when an unread scan is first read; results are cached in `.papermatrix-ocr.json`. Each OCR line comes back marked with its confidence, e.g. `[ocr 0.93] Account holder: Ana Ruiz`. Sideways and upside-down scans are detected and turned upright. Language data is read from the installed package, never downloaded. `PAPERMATRIX_OCR=off` turns OCR off. English only for now.

## For developers

One TypeScript core with four front ends: the website, the CLI, the MCP server and the local review page. They share one core (`src/core.ts`); only the platform layer differs (`src/platform-node.ts`, `src/web.ts`).

### Run the website yourself

```bash
pnpm install
pnpm site        # builds site-dist/ (static files only) and serves it on http://127.0.0.1:4890
```

`site-dist/` can be put on any static host; `_headers` carries the security policy for hosts that read it, and `index.html` repeats it in a meta tag. Installing needs HTTPS (or 127.0.0.1). `sw.js` lists every file with a hash of them all, so any rebuild is a new version for installed copies; serve `sw.js` with no long cache lifetime.

### Quick start

Needs Node 24+. PaperMatrix is not on npm, so `npx papermatrix` would not run this code. From this repo run `pnpm install && pnpm build`, then use `node dist/cli.js` where it says `papermatrix`.

```bash
cd ~/applications/unit-4b          # a folder of PDFs
papermatrix open                   # index the PDFs; each file starts as one unsorted document
papermatrix set-people "Ana Ruiz:tenant" "Ben Okafor:guarantor"
papermatrix set-doc-types --starter rentals     # or mortgage, immigration, tax-prep, employee-onboarding
papermatrix list --by documents                 # see document ids (d1, d2, ...)
papermatrix split --doc d2 --at bundle.pdf#3    # one file holds several documents
papermatrix order-by-page-number                # fix shuffled pages using printed page numbers
papermatrix suggest-labels                      # free, local: names and keywords; suggestions only
papermatrix assign --pages lease.pdf --owner "Ana Ruiz" --type Lease --by person
papermatrix confirm --all                       # accept the suggestions you have checked
papermatrix check                               # what is unsorted, unconfirmed or missing
papermatrix export --per-person                 # papermatrix-export/ana-ruiz.pdf, ben-okafor.pdf
papermatrix ui --open                           # or review and correct it all in your browser
```

Add `--json` to any command for machine-readable output (`{"ok":true,"result":...}` or `{"ok":false,"error":{"code","message"}}`). Any command also takes `--input '<json>'`. `papermatrix help` lists every operation.

### Review and correct in your browser

```bash
papermatrix ui --open       # in the folder; prints an address on 127.0.0.1
```

You see the grid of people × document types, with every document as a card showing its pages. Things that need you are marked: unsorted documents, suggestions to check, and required cells that are still empty.

- Drag a document, or a single page, onto a cell to file it. Drag it back to Unsorted to unfile it.
- Click a document to see its pages large. There you can set whose and what it is, confirm, split, join, reorder pages, leave pages out, turn a picture, or read the OCR text.
- Anything you set is confirmed. An agent's labels stay "check me" until you confirm them. Undo (Ctrl/⌘+Z) steps back one change.
- Export writes the ordered PDFs and refuses while labels are still only suggestions.
- If an agent is sorting the same folder over MCP, its changes appear as they land, so you can watch and fix as it goes.

The page is served from this computer only and loads nothing from the internet. Each run prints a new secret address; other websites and other computers are refused.

### Use with agents (MCP)

`papermatrix mcp` runs an MCP server over stdio. It has one tool per operation (`open`, `set_people`, `set_doc_types`, `list`, `text`, `render_page`, `suggest_labels`, `label`, `confirm`, `split`, `join`, `move`, `reorder`, `order_by_page_number`, `exclude`, `restore`, `check`, `export`, `undo`), plus `render_page` with `--images`.

- `--root <folder>` (repeatable): the only folders the tools may touch. Paths outside them, including through symlinks, are refused.
- `--images`: add `render_page`, which returns a page as an image the agent can see. That image is sent to the agent's model. Off by default: the agent then gets text only.
- `--dir <folder>`: the default workspace, so calls can leave out `dir`. If you give no `--root`, `--dir` is the root.
- Labels made through MCP are always recorded as `agent` suggestions. A person confirms them (ask your agent to call `confirm` once you have checked).

**Claude Code**

```bash
claude mcp add papermatrix -- node /path/to/papermatrix/dist/cli.js mcp --root ~/Documents/applications
# add --images after mcp to let the agent see page pictures
```

**Claude Desktop** (`claude_desktop_config.json`), and any other MCP client that starts stdio servers:

```json
{
  "mcpServers": {
    "papermatrix": {
      "command": "node",
      "args": ["/path/to/papermatrix/dist/cli.js", "mcp", "--root", "/Users/you/Documents/applications"]
    }
  }
}
```

`/path/to/papermatrix` is where you cloned this repo; run `pnpm install && pnpm build` there first.

**Privacy:** the server makes no network calls and never moves your files; OCR and rendering run locally. But page text your agent reads (`text`) is sent to the agent's model provider, and so are page images if you started the server with `--images`.

**Which agent:** your choice; PaperMatrix is a tool and works with any MCP client. Open-source models are a good fit, and running one on your own machine keeps page text local too (we have not benchmarked them yet). If you want one low-cost hosted option, a Haiku-class model did well in our tests (results below). For a fully local setup with Qwen in Ollama, see [docs/local-models.md](docs/local-models.md).

### How it works

- State lives in `.papermatrix.json` next to the PDFs: sources (with SHA-256), pages, people, document types, documents, order and undo history. It is versioned (`papermatrix/1`) and validated on every load.
- Pages are named `file.pdf#3` (ranges: `file.pdf#3-5`). Documents are named `d1`, `d2`, ...
- Every label records who made it (`person`, `agent` or `rule`), a confidence, and whether it is confirmed. Agent and rule labels are suggestions until confirmed. Labels default to `agent`; pass `--by person` when a human decides.
- A document missing an owner or a type is **Unsorted**. Nothing is guessed into a cell: if two people are named on a page, no owner is suggested.
- Export order: people in list order, then document types in list order, then documents in order. Unsorted documents and excluded pages are left out. Export refuses unconfirmed suggestions unless `--allow-suggested`, and refuses if a source file changed since it was opened.
- `undo` steps back one change (last 50 kept).

Not yet: OCR languages other than English.

### Develop

```bash
pnpm install
pnpm test     # typecheck + tests; synthetic PDFs with made-up people, network blocked; the website tests drive
              # the installed Chrome (skipped without it)
pnpm build    # compile to dist/
pnpm bench:ocr                          # OCR accuracy and speed on 30 scan-like pages
pnpm bench:ocr --browser                # the same pages through the website in Chrome (OCR in a Web Worker)
pnpm build:site                         # the website, into site-dist/
pnpm check:browser Safari               # the website in a browser the tests cannot drive, compared with Node
pnpm build:mcpb                         # the Claude Desktop extension, for this platform
pnpm eval:agent --set hard --split dev --cases 3 --model claude-sonnet-5-5   # agent test via MCP
```

The agent test is not part of `pnpm test`. It needs a signed-in `claude` CLI, costs model usage, and scores each page as right, wrong (in the wrong cell, the worse outcome) or left unsorted. Cases use made-up people. `--set hard` (default) is mostly scans: noise, skew, blur, sideways pages and phone shots, mixed with born-digital pages, plus joint accounts, nameless continuation pages, nicknames, misspelled names, look-alike types (W-2/1099, pay stub/offer letter, lease/renewal), duplicates and pages that belong to nobody. The harness opens the folder and sets people and types; the agent sorts. `--split heldout` uses separate seeds and prints only totals. `--set basic` is the earlier clean-text set.

Last run (2026-11-02, hard set). Held-out: 10 cases (434 pages), 2 runs per case; dev: 10 cases (220 pages).

| Model | Page images | Dev right / wrong / unsorted | Held-out right / wrong / unsorted | Cost per run |
|---|---|---|---|---|
| claude-haiku-5-5 | off (default) | 98.6% / 0% / 1.4% (10 runs) | 94.9% / 0% / 5.1% (20 runs) | $0.01 |
| qwen3.5:27b (local, Ollama) | off (default) | 100% / 0% / 0% (1 run) | 98.2% / 0% / 1.8% (10 runs) | $0 (about 25 min per case on an M4 Max) |
| claude-sonnet-5-5 | off (default) | 98.6% / 0% / 1.4% (10 runs) | 97.2% / 0% / 2.8% (20 runs) | $0.11 |
| claude-opus-5-5 | on | 99.1% / 0% / 0.9% (10 runs) | 99.1% / 0% / 0.9% (20 runs) | $0.27 |
| claude-sonnet-5-5 | on | 100% / 0% / 0% (10 runs) | 99.5% / 0% / 0.5% (20 runs) | $0.11 |
| claude-haiku-5-5 | on | 99.2% / 0% / 0.8% (30 runs) | 94.5% / 0% / 5.5% (20 runs) | $0.01 |

`--images off` is the default for both the server and `pnpm eval:agent`; pass `--images on` to repeat the image runs. Opus was not rerun with images off. The Haiku images-off row was rerun after the page-number fix; before it, the same row was 99.1% (dev) and 96.1% (held-out), a gap within run-to-run spread (one held-out case ranged 84–100% across its two runs). Other rows predate the fix.

What we saw: no model put a page in the wrong cell. Smaller models left more pages unsorted (Haiku 4–6% on held-out, at about a tenth of Sonnet's cost), mostly unnamed continuation pages such as a statement's page 2 scanned before page 1. Whatever agent you use, look at the unsorted pages after a run (`list`) and sort those yourself. Turning page images on helped Sonnet (97.2% to 99.5% right) but not Haiku.

The free local rules alone (`suggest_labels` with OCR) placed 19% right and 12% wrong on held-out. On the agent test's 180 held-out scanned pages, printed page numbers are 156 right / 2 wrong / 22 not found (before the margin re-read: 147 / 11 / 22). Numbers the reads disagree on are left blank rather than guessed.

Everything above was measured with scan fixtures drawn in the computer's own Helvetica, Times New Roman, Courier New and Arial. Fixtures are now drawn in one font file (Liberation Sans, which comes with pdf.js), so they are the same on every computer; the figures above have not been rerun on them. OCR bench on the new fixtures (`pnpm bench:ocr`, 30 pages, varied footers; Linux x64, Node 24): 1.2% character error rate, 30 of 30 names read exactly, page numbers 25 right / 1 wrong / 4 not found, about 1.6 s per page. On the old fixtures it was 0.8%, 29 of 30, and 29 / 0 / 1.

MIT licence.
