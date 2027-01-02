import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { orphanedTunnelClients } from '../src/main/tunnel/orphans.js';

let root = '';
afterEach(() => rmSync(root, { recursive: true, force: true }));
function add(pid: number, comm: string, parent: number, args: string[], uid = 1000): void {
  mkdirSync(path.join(root, String(pid)));
  writeFileSync(path.join(root, String(pid), 'comm'), `${comm}\n`);
  writeFileSync(path.join(root, String(pid), 'cmdline'), args.join('\0') + '\0');
  writeFileSync(path.join(root, String(pid), 'status'), `Name:\t${comm}\nPPid:\t${parent}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
}

it('finds only this tunnel’s clients whose app is gone', async () => {
  root = mkdtempSync(path.join(tmpdir(), 'cos-proc-'));
  const client = (id: string) => ['/app/tunnel-client', 'run', '--control-plane.tunnel-id', id];
  add(1, 'systemd', 0, ['/sbin/init']);
  add(20, 'systemd', 1, ['/usr/lib/systemd/systemd', '--user']);
  add(30, 'chat-on-steroid', 20, ['/app/chat-on-steroids']);
  add(40, 'tunnel-client', 20, client('tunnel_a'));
  add(41, 'tunnel-client', 30, client('tunnel_a'));
  add(42, 'tunnel-client', 20, client('tunnel_b'));
  add(43, 'tunnel-client', 1, client('tunnel_a'), 0);
  add(44, 'bash', 20, ['/bin/bash', '-c', 'tunnel-client', 'tunnel_a']);
  expect(await orphanedTunnelClients('tunnel_a', root, 1000)).toEqual([40]);
});
