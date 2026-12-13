import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';

const localTools = new Set([
  'discover_knowledge_evidence', 'trace_knowledge_evidence', 'read_knowledge_page', 'check_knowledge_quote',
  'get_distillation_result', 'search_spinel_experiments', 'search_preparation_conditions',
  'search_route_constraints', 'get_sample_preparation', 'get_preparation_evidence',
  'inspect_paper_sources', 'read_paper_pages', 'plan_research_task',
]);

// A cold full-text ranking pass can take seconds. Keep the native pipe responsive,
// and share one index between the manual reader and individual chat sessions.
export function createDesktopTools({ projectRoot }) {
  const readerId = randomUUID();
  const pending = new Map();
  let worker, closed = false;
  function connect() {
    if (closed) throw new Error('工作区已关闭。');
    if (worker) return worker;
    const thread = new Worker(new URL('./desktop-tool-runner.mjs', import.meta.url), {
      workerData: { projectRoot }, execArgv: [], stdout: true, stderr: true,
    });
    // Never let a dependency's console output enter the JSON pipe.
    thread.stdout.resume();
    thread.stderr.resume();
    function lost(error) {
      if (worker !== thread) return;
      worker = undefined;
      for (const job of [...pending.values()]) job.finish(error);
    }
    thread.on('error', lost);
    thread.on('exit', () => lost(new Error('检索进程已退出，请重新检索。')));
    thread.on('message', ({id, value, error}) => pending.get(id)?.finish(error ? new Error(error) : null, value));
    worker = thread;
    return thread;
  }
  async function execute(name, args, sessionId, signal) {
    signal?.throwIfAborted();
    if (!localTools.has(name)) throw new Error('不支持该检索操作。');
    if (pending.size >= 12) throw new Error('检索任务较多，请稍后再试。');
    const id = randomUUID(), thread = connect();
    return new Promise((accept, reject) => {
      const finish = (error, value) => {
        signal?.removeEventListener('abort', abort);
        pending.delete(id);
        if (error) reject(error);
        else accept(value);
      };
      const abort = () => {
        thread.postMessage({ cancel: id });
        finish(signal.reason);
      };
      signal?.addEventListener('abort', abort, {once:true});
      pending.set(id, {finish});
      try { thread.postMessage({id, name, args, sessionId}); }
      catch (error) { finish(error); }
    });
  }
  return {
    execute,
    run({name, args}) {
      return execute(name, args, readerId, AbortSignal.timeout(180000));
    },
    async close() {
      closed = true;
      for (const job of [...pending.values()]) job.finish(new Error('检索已结束。'));
      await worker?.terminate();
    },
  };
}
