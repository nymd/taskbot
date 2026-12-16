export function initReliability(): void {}

export async function runLedgered<T>(_botId: string, _callId: string, fn: () => Promise<T>): Promise<T> {
  return fn();
}
