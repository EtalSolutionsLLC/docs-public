-- The scheduled-task lock (multisaas-foundation 0.19.0, src/task-lock.js): one row per scheduled
-- task while a worker runs it, so a task runs on one worker at a time however many instances the
-- platform starts. A lease, not a session lock: taken, renewed and released with single statements,
-- so it works through a connection pooler. A row whose lease ran out belongs to a worker that died;
-- the next run takes it over.
CREATE TABLE IF NOT EXISTS public.scheduled_task_locks (
  task text PRIMARY KEY,
  holder text NOT NULL,
  locked_until timestamptz NOT NULL,
  locked_at timestamptz NOT NULL DEFAULT now()
);
