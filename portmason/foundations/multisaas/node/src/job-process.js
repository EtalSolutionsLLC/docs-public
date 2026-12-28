// One scheduled-task job in its own process (started by the worker's job runner in
// scheduled-tasks.js): loads the app's task module, runs the named task, and reports to the worker
// over IPC: a heartbeat every few seconds while its event loop is free, "done" or "failed" at the end.
// A job that stops beating (its event loop is stuck) or overruns its time limit is killed by the worker.
//
// The task module exports tasks: { '<task-name>': async (message, { progress }) => result }.
// progress(detail) reports progress (and counts as a heartbeat).
import { pathToFileURL } from 'node:url';

const [taskModule, task] = process.argv.slice(2);
const send = value => { try { process.send?.(value); } catch {} };
const beat = setInterval(() => send({ type: 'heartbeat' }), Number(process.env.PM_JOB_HEARTBEAT_MS) || 5000);
beat.unref();

process.once('message', async ({ message }) => {
  try {
    const module = await import(pathToFileURL(taskModule).href);
    const tasks = module.tasks ?? module.default?.tasks ?? {};
    const work = Object.hasOwn(tasks, task) ? tasks[task] : null;
    if (typeof work !== 'function') throw Object.assign(new Error(`Unknown scheduled task: ${task}`), { code: 'unknown_task' });
    const result = await work(message, { progress: detail => send({ type: 'progress', detail }) });
    send({ type: 'done', result: result === undefined ? null : JSON.parse(JSON.stringify(result)) });
    clearInterval(beat);
    process.exitCode = 0;
  } catch (error) {
    send({ type: 'failed', error: { message: error?.message ?? String(error), code: error?.code ?? null } });
    clearInterval(beat);
    process.exitCode = 1;
  } finally {
    setTimeout(() => process.exit(), 50).unref();
  }
});
