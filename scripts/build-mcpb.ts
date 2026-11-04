// Build the Claude Desktop extension (.mcpb, a zip with manifest.json): the MCP server and its production dependencies,
// installed offline from the local pnpm store. One click in Claude Desktop installs it and asks for the folder of PDFs.
//   node scripts/build-mcpb.ts [out=papermatrix-<platform>-<arch>.mcpb]
// The @napi-rs/canvas binary (rendering, OCR) is built for one platform, so the bundle is per platform and architecture.
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import '../src/index.ts';
import { toolsFor } from '../src/tools.ts';
import '../src/mcp.ts'; // adds open_review

const ROOT = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
const out = resolve(process.argv[2] ?? join(ROOT, `papermatrix-${process.platform}-${process.arch}.mcpb`));
const stage = await mkdtemp(join(tmpdir(), 'papermatrix-mcpb-'));
const run = (cmd: string, args: string[], cwd = ROOT) => execFileSync(cmd, args, { cwd, stdio: ['ignore', 'ignore', 'inherit'] });

try {
  run('pnpm', ['build']);
  // Production dependencies only, from the local store (no download), as plain folders (a zip keeps no symlinks).
  run('pnpm', ['--filter', 'papermatrix', 'deploy', '--prod', '--legacy', '--offline', '--config.node-linker=hoisted', join(stage, 'server')]);
  const nm = join(stage, 'server/node_modules');
  // What the server never loads: other Tesseract builds, pdf.js's browser build, viewer, source maps and types.
  const tess = join(nm, 'tesseract.js-core');
  const keep = new Set(['tesseract-core-relaxedsimd-lstm', 'tesseract-core-simd-lstm', 'tesseract-core-lstm']);
  for (const f of await readdir(tess)) {
    const base = f.replace(/\.wasm\.js$|\.wasm$|\.js$/, '');
    if (f.endsWith('.wasm.js') || (/^tesseract-core/.test(f) && !keep.has(base))) await rm(join(tess, f));
  }
  for (const d of ['build', 'web', 'types', 'image_decoders']) await rm(join(nm, 'pdfjs-dist', d), { recursive: true, force: true });
  run('find', [nm, '-name', '*.map', '-delete']);

  const tools = toolsFor({ roots: [], images: false }).map(t => ({ name: t.name, description: t.textOnly ?? t.description.split('. ')[0]! + '.' }));
  const manifest = {
    manifest_version: '0.3',
    name: 'papermatrix',
    display_name: 'PaperMatrix',
    version: pkg.version,
    description: 'Sort a folder of PDFs into a grid of people × document types and export ordered PDFs. Files stay on this computer.',
    long_description: 'Claude reads page text (OCR for scans runs on this computer) and sorts pages into a grid: people (rows) × '
      + 'document types (columns). Ask Claude to open the review page to check and correct it yourself in the browser. Only the '
      + 'folder you choose can be touched; page images are not sent to the model.',
    author: { name: 'PaperMatrix contributors' },
    license: 'MIT',
    keywords: ['pdf', 'documents', 'paperwork', 'ocr', 'privacy'],
    server: {
      type: 'node',
      entry_point: 'server/dist/cli.js',
      mcp_config: {
        command: 'node',
        args: ['${__dirname}/server/dist/cli.js', 'mcp', '--root', '${user_config.folder}', '--dir', '${user_config.folder}'],
      },
    },
    user_config: {
      folder: {
        type: 'directory', title: 'Folder of PDFs', required: true,
        description: 'The folder to sort. PaperMatrix reads and writes only here (.papermatrix.json and papermatrix-export/).',
      },
    },
    tools,
    compatibility: { platforms: [process.platform], runtimes: { node: pkg.engines.node } },
  };
  await writeFile(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  await rm(out, { force: true });
  run('zip', ['-qrX', out, 'manifest.json', 'server'], stage);
  console.log(`Built ${out}: ${((await stat(out)).size / 1e6).toFixed(1)} MB, ${tools.length} tools, for ${process.platform}-${process.arch}`);
} finally {
  await rm(stage, { recursive: true, force: true });
}
