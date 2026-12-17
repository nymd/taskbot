import { readFileSync } from 'node:fs';

export interface ApnsConfig {
  keyPath: string;
  keyId: string;
  teamId: string;
  topic: string;
  key: string;
}

export function readApnsConfig(env: NodeJS.ProcessEnv = process.env): ApnsConfig | null {
  const keyPath = env.APNS_KEY_PATH;
  const keyId = env.APNS_KEY_ID;
  const teamId = env.APNS_TEAM_ID;
  const topic = env.APNS_TOPIC;
  if (!keyPath || !keyId || !teamId || !topic) return null;
  let key: string;
  try {
    key = readFileSync(keyPath, 'utf8');
  } catch {
    return null;
  }
  return { keyPath, keyId, teamId, topic, key };
}

export interface ApnsEvent {
  kind: 'approval' | 'question' | 'task' | 'inbox';
  id: string;
}

export function notifyDevices(userId: string, ev: ApnsEvent): void {
  // Filled in during Task 1e.
}