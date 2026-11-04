// Everything PaperMatrix does, on whichever platform was set (platform-node.ts in Node, web.ts in a browser).
export * from './types.ts';
export { STARTERS, STARTER_INFO, addStarters, checkStarter } from './starters.ts';
export { setPlatform, platform } from './platform.ts';
export type { Platform, Canvas } from './platform.ts';
export { OCR_DPI, ocrPage } from './ocr.ts';
export type { Starter } from './starters.ts';
export { load, workspacePath } from './workspace.ts';
export { readPdfText, findPrintedNumber } from './pdf.ts';
export { suggestOwner, suggestType } from './suggest.ts';
export {
  open, setPeople, setDocTypes, label, label as assign, confirm, move, reorder, exclude, restore, split, join,
  orderByPageNumber, suggestLabels, text, list, check, exportPdfs, undo, renderPage, renderPageImage,
} from './ops.ts';
export type { OpenResult, PersonInput, DocTypeInput, LabelArgs, Suggestion, DocView, ListBy, Issue, ExportArgs } from './ops.ts';
