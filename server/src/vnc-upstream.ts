import net from 'node:net';
import { WebSocket } from 'ws';
import type { VncTarget } from './provider-types.js';

/** A VNC upstream: Orgo's websockify (WebSocket) or a local desktop's x11vnc (TCP). */
export interface Upstream { send(b: Buffer): void; close(): void; isOpen(): boolean }

export async function openUpstream(target: VncTarget, onData: (b: Buffer) => void, onClose: (why: string) => void, onError: (e: Error) => void): Promise<Upstream> {
  if (target.kind === 'ws') {
    const ws = new WebSocket(target.url, ['binary']);
    ws.on('message', (data: Buffer) => onData(Buffer.from(data)));
    ws.on('close', (code, reason) => onClose(`upstream closed ${code} ${reason}`));
    ws.on('error', (e) => onError(e as Error));
    await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', (e) => rej(e as Error)); });
    return { send: (b) => ws.send(b), close: () => ws.close(), isOpen: () => ws.readyState === WebSocket.OPEN };
  }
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
