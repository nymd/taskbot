export type Origin = 'user' | 'routine' | 'self';

export type SelfEnqueueFn = (botId: string, text: string) => boolean;

let selfEnqueue: SelfEnqueueFn | null = null;

export function setSelfEnqueue(fn: SelfEnqueueFn | null): void {
  selfEnqueue = fn;
}

export function enqueueSelf(botId: string, text: string): boolean {
  return selfEnqueue ? selfEnqueue(botId, text) : false;
}

export function isPaused(_userId: string): boolean {
  return false;
}

export function setPaused(_userId: string, _paused: boolean): void {}
