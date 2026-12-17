import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';

export const dayPlanApi = new Hono<AuthVars>();
dayPlanApi.use('*', requireUser);