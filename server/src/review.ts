import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';

export const reviewApi = new Hono<AuthVars>();
reviewApi.use('*', requireUser);