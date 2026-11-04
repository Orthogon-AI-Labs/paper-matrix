// Drive the installed Chrome for the website tests, with no extra dependency: the DevTools protocol over a pipe
// (--remote-debugging-pipe), so the test process opens no socket at all. Chrome is cut off from everything but this
// computer (outside host names do not resolve and other traffic goes to a dead proxy), and every request the page or its
// workers make is recorded, so a request to another origin fails the test even if it could not have succeeded.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';

const CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];
export const chromePath = (): string | undefined => CANDIDATES.find(p => p && existsSync(p));

type Msg = { id?: number; method?: string; params?: any; result?: any; error?: { message: string }; sessionId?: string };

export class Chrome {
  private seq = 0;
  private waiting = new Map<number, { ok: (r: any) => void; no: (e: Error) => void }>();
  private listeners = new Set<(m: Msg) => void>();
  /** Every URL requested by any page or worker, and console errors and policy violations. */
  readonly requests: string[] = [];
  readonly problems: string[] = [];
  /** Responses a page or worker got from a service worker's cache. */
  readonly fromServiceWorker: string[] = [];

  private proc: ChildProcess;
  private profile: string;

  private constructor(proc: ChildProcess, profile: string) {
    this.proc = proc;
    this.profile = profile;
    const out = proc.stdio[4] as Readable;
    let buf = '';
    out.setEncoding('utf8');
    out.on('data', (d: string) => {
      buf += d;
      for (let i; (i = buf.indexOf('\0')) >= 0; buf = buf.slice(i + 1)) this.onMessage(JSON.parse(buf.slice(0, i)));
    });
  }

  static async launch(): Promise<Chrome> {
    const path = chromePath();
    if (!path) throw new Error('No Chrome found; set CHROME_PATH.');
    const profile = await mkdtemp(join(tmpdir(), 'papermatrix-chrome-'));
    const proc = spawn(path, [
      '--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps',
      '--disable-extensions', '--disable-component-extensions-with-background-pages', '--disable-features=Translate,OptimizationHints,MediaRouter,AutofillServerCommunication',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--proxy-server=http://127.0.0.1:9',
      '--window-size=1400,900', 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    const c = new Chrome(proc, profile);
    await c.send('Target.setDiscoverTargets', { discover: false });
    return c;
  }

  private onMessage(m: Msg) {
    if (m.id !== undefined) {
      const w = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (m.error) w?.no(new Error(m.error.message));
      else w?.ok(m.result);
      return;
    }
    if (m.method === 'Network.requestWillBeSent') this.requests.push(m.params.request.url);
    if (m.method === 'Network.responseReceived' && m.params.response.fromServiceWorker) this.fromServiceWorker.push(m.params.response.url);
    if (m.method === 'Runtime.exceptionThrown') this.problems.push(`exception: ${m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text}`);
    if (m.method === 'Log.entryAdded' && (m.params.entry.level === 'error' || /Content Security Policy/i.test(m.params.entry.text))) {
      this.problems.push(`${m.params.entry.source}: ${m.params.entry.text} ${m.params.entry.url ?? ''}`);
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') this.problems.push(`console: ${m.params.args.map((a: any) => a.value ?? a.description).join(' ')}`);
    if (m.method === 'Target.attachedToTarget') void this.watch(m.params.sessionId, m.params.waitingForDebugger);
    for (const f of this.listeners) f(m);
  }

  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = ++this.seq;
    return new Promise((ok, no) => {
      this.waiting.set(id, { ok, no });
      (this.proc.stdio[3] as Writable).write(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }) + '\0');
    });
  }

  /** Record requests and problems in a page or worker, and in the workers it starts. */
  /** (A page's auto-attach includes its service worker.) The enables are sent before the target is let run, and so
   * apply from its first request; they are awaited after, as a paused service worker answers only once running. */
  private async watch(sessionId: string, paused = false) {
    const ready = Promise.all([
      this.send('Network.enable', {}, sessionId), this.send('Runtime.enable', {}, sessionId), this.send('Log.enable', {}, sessionId).catch(() => {}),
      this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId).catch(() => {}),
    ]);
    if (paused) await this.send('Runtime.runIfWaitingForDebugger', {}, sessionId);
    await ready;
  }

  async page(url: string): Promise<Page> {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    await this.watch(sessionId);
    await this.send('Page.enable', {}, sessionId);
    const page = new Page(this, sessionId);
    await page.goto(url);
    return page;
  }

  onEvent(f: (m: Msg) => void) {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }

  async close() {
    await this.send('Browser.close').catch(() => {});
    await new Promise(r => (this.proc.exitCode !== null ? r(null) : this.proc.once('exit', r)));
    await rm(this.profile, { recursive: true, force: true });
  }
}

export class Page {
  private c: Chrome;
  readonly session: string;

  constructor(c: Chrome, session: string) {
    this.c = c;
    this.session = session;
  }

  send(method: string, params: object = {}) {
    return this.c.send(method, params, this.session);
  }

  async goto(url: string) {
    const loaded = new Promise<void>(ok => {
      const off = this.c.onEvent(m => {
        if (m.sessionId === this.session && m.method === 'Page.loadEventFired') {
          off();
          ok();
        }
      });
    });
    await this.send('Page.navigate', { url });
    await loaded;
  }

  /** Evaluate in the page (awaiting promises) and return the value. */
  async eval<T = any>(expression: string): Promise<T> {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`In the page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value as T;
  }

  async waitFor(expression: string, timeout = 60_000): Promise<void> {
    const end = Date.now() + timeout;
    // A page that reloads meanwhile (an app update) just means: ask again.
    const check = () => this.eval(`(async () => !!(await (${expression})))()`).catch(e => {
      if (/context|navigat|Inspected target/i.test(String(e.message))) return false;
      throw e;
    });
    while (!(await check())) {
      if (Date.now() > end) throw new Error(`Timed out waiting for: ${expression}`);
      await new Promise(r => setTimeout(r, 100));
    }
  }

  /** Put files in an <input type=file>, as if the person picked them. */
  async setFiles(selector: string, files: string[]) {
    const { root } = await this.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await this.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    await this.send('DOM.setFileInputFiles', { nodeId, files });
  }

  async click(selector: string) {
    await this.eval(`document.querySelector(${JSON.stringify(selector)}).click()`);
  }
}
