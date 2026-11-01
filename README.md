# PaperMatrix

Sort the pages of a pile of PDFs into a grid of **who** (people) × **what** (document types), then export clean, ordered PDFs. Everything runs on your machine.

Built for agents first: one TypeScript core, a CLI today, an MCP server next.

## Privacy

- Your files stay on your machine. PaperMatrix makes no network calls; the test suite blocks the network to prove it.
- **But anything an agent reads goes to that agent's model.** If an AI agent runs `papermatrix text`, the page text is sent to whatever model that agent uses. Choose your agent with that in mind.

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

## How it works

- State lives in `.papermatrix.json` next to the PDFs: sources (with SHA-256), pages, people, document types, documents, order and undo history. It is versioned (`papermatrix/1`) and validated on every load.
- Pages are named `file.pdf#3` (ranges: `file.pdf#3-5`). Documents are named `d1`, `d2`, ...
- Every label records who made it (`person`, `agent` or `rule`), a confidence, and whether it is confirmed. Agent and rule labels are suggestions until confirmed. Labels default to `agent`; pass `--by person` when a human decides.
- A document missing an owner or a type is **Unsorted**. Nothing is guessed into a cell: if two people are named on a page, no owner is suggested.
- Export order: people in list order, then document types in list order, then documents in order. Unsorted documents and excluded pages are left out. Export refuses unconfirmed suggestions unless `--allow-suggested`, and refuses if a source file changed since it was opened.
- `undo` steps back one change (last 50 kept).

Not yet: rendering pages to images, the MCP server, and the website.

## Develop

```bash
pnpm install
pnpm test     # typecheck + tests; synthetic PDFs with made-up people, network blocked
pnpm build    # compile to dist/
```

MIT licence.
