// Preloaded with --import for every test run (and the CLI subprocesses it starts).
// Any outbound network call throws and is recorded, so even a swallowed attempt is caught.
import dgram from 'node:dgram';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import tls from 'node:tls';

const attempts: string[] = [];

export function networkAttempts(): string[] {
  return attempts;
}

function blocked(name: string) {
  return (..._args: unknown[]): never => {
    attempts.push(name);
    if (process.env.PM_NETWORK_REPORT) process.stderr.write(`PM-NETWORK-ATTEMPT ${name}\n`);
    throw new Error(`Network blocked in tests: ${name}`);
  };
}

const g = globalThis as Record<string, unknown>;
g.fetch = async (...a: unknown[]) => blocked('fetch')(...a);
for (const k of ['WebSocket', 'EventSource']) if (k in g) g[k] = blocked(k);

net.Socket.prototype.connect = blocked('net.Socket.connect') as typeof net.Socket.prototype.connect;
Object.assign(net, { connect: blocked('net.connect'), createConnection: blocked('net.createConnection') });
Object.assign(tls, { connect: blocked('tls.connect') });
Object.assign(http, { request: blocked('http.request'), get: blocked('http.get') });
Object.assign(https, { request: blocked('https.request'), get: blocked('https.get') });
Object.assign(dgram, { createSocket: blocked('dgram.createSocket') });
// Listening on 127.0.0.1 (the website tests' static server) looks up the address literal, which needs no network.
const lookup = dns.lookup;
const LOOPBACK = new Set(['127.0.0.1', '::1']);
for (const k of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny'] as const) {
  const block = blocked(`dns.${k}`);
  Object.assign(dns, { [k]: k === 'lookup' ? (h: string, ...a: unknown[]) => (LOOPBACK.has(h) ? (lookup as Function)(h, ...a) : block(h)) : block });
  Object.assign(dns.promises, { [k]: blocked(`dns.promises.${k}`) });
}
syncBuiltinESMExports();
