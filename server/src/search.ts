import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';

export const searchApi = new Hono<AuthVars>();
searchApi.use('*', requireUser);