import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';

export const taskPlanApi = new Hono<AuthVars>();
taskPlanApi.use('*', requireUser);