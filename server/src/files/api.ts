import { Hono } from 'hono';
import { requireUser, type AuthVars } from '../lib/auth.js';

export const filesApi = new Hono<AuthVars>();
filesApi.use('*', requireUser);