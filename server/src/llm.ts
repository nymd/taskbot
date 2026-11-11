import OpenAI from 'openai';
import { env } from './env.js';

export function llmClient(timeoutMs: number): OpenAI {
  return new OpenAI({ apiKey: env.llmKey || 'not-needed', baseURL: env.llmBaseUrl, timeout: timeoutMs });
}
