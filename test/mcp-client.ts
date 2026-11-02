import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const noNet = fileURLToPath(new URL('./no-network.ts', import.meta.url));

/** A minimal MCP client over the server's stdio, with the network blocked in the server process. */
export class Client {
  proc: ChildProcessWithoutNullStreams;
  stderr = '';
  private next = 1;
  private waiting = new Map<number | null, (m: any) => void>();
  constructor(args: string[], env: Record<string, string> = {}) {
    this.proc = spawn(process.execPath, ['--import', noNet, cli, 'mcp', ...args], {
      env: { ...process.env, PM_NETWORK_REPORT: '1', ...env },
    });
    this.proc.stderr.on('data', d => (this.stderr += d));
    createInterface({ input: this.proc.stdout }).on('line', line => {
      const m = JSON.parse(line);
      this.waiting.get(m.id)?.(m);
      this.waiting.delete(m.id);
    });
  }
  raw(line: string, id: number | null): Promise<any> {
    return new Promise(res => {
      this.waiting.set(id, res);
      this.proc.stdin.write(line + '\n');
    });
  }
  request(method: string, params?: unknown): Promise<any> {
    const id = this.next++;
    return this.raw(JSON.stringify({ jsonrpc: '2.0', id, method, params }), id);
  }
  notify(method: string) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  }
  async init(version = '2025-11-25') {
    const r = await this.request('initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    this.notify('notifications/initialized');
    return r.result;
  }
  /** Call a tool; returns structuredContent, and checks the text content says the same. */
  async call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; data: any; content: any[] }> {
    const r = await this.request('tools/call', { name, arguments: args });
    assert.ok(r.result, `tools/call ${name} gave a JSON-RPC error: ${JSON.stringify(r.error)}`);
    const text = r.result.content.find((c: any) => c.type === 'text');
    assert.deepEqual(JSON.parse(text.text), r.result.structuredContent);
    return { isError: !!r.result.isError, data: r.result.structuredContent, content: r.result.content };
  }
  async ok(name: string, args: Record<string, unknown>) {
    const r = await this.call(name, args);
    assert.equal(r.isError, false, `${name}: ${JSON.stringify(r.data)}`);
    return r.data;
  }
  close(): Promise<number | null> {
    this.proc.stdin.end();
    return new Promise(res => this.proc.on('close', res));
  }
}
