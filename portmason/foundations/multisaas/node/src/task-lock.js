// The scheduled-task lock (0.19.0): a task runs on one worker at a time, however many instances the
// platform starts. A lease row per task in the app's own database (sql/006_task_locks.sql), taken,
// renewed and released with single statements, so it works through a connection pooler (Neon's, in
// transaction mode) and holds no connection between them. A worker that dies mid-job leaves its lease
// to run out (leaseSeconds, the job runner's stall window); the next run after that takes the task.
//
//   const lock = createTaskLock(pool, { leaseSeconds: 90 });
//   const held = await lock.acquire('mint-sync');   // null when another worker holds it
//   await held.renew(); ... await held.release();
//
// Work messages (publishWork) are never locked: each carries its own data.
import { randomUUID } from 'node:crypto';

export function createTaskLock(pool, { leaseSeconds = 90, holderId = randomUUID } = {}) {
  if (typeof pool?.query !== 'function') throw new Error('The scheduled-task lock needs the app database pool');
  return {
    async acquire(task) {
      const holder = holderId();
      const { rows } = await pool.query(`
        INSERT INTO public.scheduled_task_locks (task, holder, locked_until)
        VALUES ($1, $2, now() + make_interval(secs => $3))
        ON CONFLICT (task) DO UPDATE SET holder = EXCLUDED.holder, locked_until = EXCLUDED.locked_until, locked_at = now()
        WHERE public.scheduled_task_locks.locked_until < now()
        RETURNING holder`, [task, holder, leaseSeconds]);
      if (rows[0]?.holder !== holder) return null;
      return {
        renew: () => pool.query(`UPDATE public.scheduled_task_locks SET locked_until = now() + make_interval(secs => $3)
          WHERE task = $1 AND holder = $2`, [task, holder, leaseSeconds]),
        release: () => pool.query('DELETE FROM public.scheduled_task_locks WHERE task = $1 AND holder = $2', [task, holder]),
      };
    },
  };
}

// For tests and for createJobRunner without a database: one worker process's own tasks only.
export function createLocalTaskLock() {
  const held = new Set();
  return {
    async acquire(task) {
      if (held.has(task)) return null;
      held.add(task);
      return { renew: async () => {}, release: async () => { held.delete(task); } };
    },
  };
}
