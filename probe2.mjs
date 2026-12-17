import { db } from './server/src/db.js';
import { initRoutines, unscheduleRoutine } from './server/src/routines.js';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u1','u1@x','U1',1);
db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b1','u1','B1',1,1);
db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,last_run_at,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run('r1','b1','R1','p','*/5 * * * *','UTC',1,null,1);
initRoutines(() => Promise.resolve());
console.log('scheduled');
