# Contributing

## Add your field of work

PaperMatrix ships starter lists of document types for a few kinds of paperwork: rentals, mortgage, immigration, tax prep and employee onboarding. If you sort another kind (insurance claims, school admissions, small-business loans, ...), add a starter so others can use it.

1. Copy one of the files in [`starters/`](starters) to `starters/<your-field>.json`. Name it in lowercase words joined by `-`.
2. Fill it in:
   - `description`: one line saying what paperwork it is for.
   - `roles`: the kinds of people in a file, e.g. `["client", "spouse"]`.
   - `docTypes`: one entry per document type, each with:
     - `id`: lowercase words joined by `-`;
     - `name`: the column title people see;
     - `requiredFor` (optional): roles that must have one, used by `check`;
     - `rule.keywords` (optional): phrases that suggest the type when they appear on a page, matched case-insensitively.
3. Run `pnpm test`. It checks every starter and says what to fix.
4. Try it: `papermatrix set-doc-types --starter <your-field>` on a folder of made-up or redacted documents.

Keywords should be words printed on the document itself (form names, titles), not guesses. Never commit real people's documents; tests use made-up people only.

## Code

`pnpm install`, then `pnpm test`, which runs offline with the network blocked. Every pull request runs the same tests on Linux and macOS. Keep changes small, add a test, and keep PaperMatrix free of network calls.
