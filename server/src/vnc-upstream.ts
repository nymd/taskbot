import net from 'node:net';
import type { VncTarget } from './computer-types.js';

/** A VNC upstream: a desktop's x11vnc (TCP). */
export interface Upstream { send(b: Buffer): void; close(): void; isOpen(): boolean }

export async function openUpstream(target: VncTarget, onData: (b: Buffer) => void, onClose: (why: string) => void, onError: (e: Error) => void): Promise<Upstream> {
  const socket = net.connect({ host: target.host, port: target.port });
  socket.setNoDelay(true);
  let timer: NodeJS.Timeout | null = null;
  await new Promise<void>((res, rej) => {
    let settled = false;
    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) rej(err);
      else res();
    };
    timer = setTimeout(() => { socket.destroy(); finish(new Error('VNC connect timeout')); }, 10_000);
    socket.once('connect', () => finish(null));
    socket.once('error', (e) => finish(e));
    socket.once('close', () => finish(new Error('upstream closed')));
    socket.on('data', onData);
    socket.on('error', (e) => onError(e));
    socket.on('close', () => onClose('upstream closed'));
  });
  return { send: (b) => socket.write(b), close: () => socket.destroy(), isOpen: () => !socket.destroyed && socket.writable };
}
