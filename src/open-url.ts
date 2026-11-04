import { spawn } from 'node:child_process';

/** Open an address in the person's default browser. PAPERMATRIX_NO_BROWSER=1 (tests) prints nothing and opens nothing. */
export function openUrl(url: string): boolean {
  if (process.env.PAPERMATRIX_NO_BROWSER) return false;
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawn(cmd, [url], { stdio: 'ignore', detached: true }).unref();
  return true;
}
