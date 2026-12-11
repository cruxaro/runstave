import {Worker} from 'node:worker_threads';
import {assertData, RunError} from './contract.js';
import {assertProfile} from './profile.js';

const TIMEOUT = {code: 'budget_exceeded', detail: 'Execution exceeded its elapsed time budget.'};
const REAP_FAILURE = {code: 'worker_failure', detail: 'The worker could not be stopped cleanly.'};

async function stopWorker(worker) {
  try {
    await worker.terminate();
    return true;
  } catch {
    // A worker that could not be reaped must not hold the CLI open.
    worker.unref();
    return false;
  }
}

export async function execute({manifest, module, input, budgetMs, signal}) {
  const started = performance.now();
  const deadline = started + budgetMs;
  const counters = new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT);
  const stats = new Int32Array(counters);
  let worker;

  function base(result) {
    return {
      ...result,
      elapsedMs: Math.ceil(performance.now() - started),
      stagedBytes: Atomics.load(stats, 0),
      hostCalls: Atomics.load(stats, 1),
    };
  }

  try {
    if (signal?.aborted) return base({code: 'cancelled', detail: 'Cancelled before execution.'});
    assertData(input, manifest.input, 'input');
    assertProfile(module, manifest);
    if (performance.now() >= deadline) return base(TIMEOUT);
    worker = new Worker(new URL('./worker.js', import.meta.url), {
      workerData: {manifest, moduleBytes: module, input, counters},
      execArgv: [],
      env: {},
      resourceLimits: {maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2},
    });
    const result = await new Promise((resolve) => {
      const cancelled = {code: 'cancelled', detail: 'Execution was cancelled.'};
      const timer = setTimeout(() => finish(TIMEOUT), Math.max(0, deadline - performance.now()));
      const abort = () => finish(cancelled);
      function finish(candidate) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        resolve(candidate);
      }
      const timed = (candidate) => signal?.aborted ? cancelled : performance.now() >= deadline ? TIMEOUT : candidate;
      worker.once('message', (message) => finish(timed(message)));
      worker.once('error', () => finish(timed({code: 'worker_failure', detail: 'The worker could not complete execution.'})));
      worker.once('exit', () => finish(timed({code: 'worker_failure', detail: 'The worker exited before reporting a result.'})));
      signal?.addEventListener('abort', abort, {once: true});
      if (signal?.aborted) abort();
    });
    const stopped = await stopWorker(worker);
    worker = undefined;
    if (!stopped) return base(REAP_FAILURE);
    if (result.code === 'success') assertData(result.output, manifest.output, 'output');
    if (signal?.aborted) return base({code: 'cancelled', detail: 'Cancelled before publication.'});
    return base(result);
  } catch (error) {
    if (worker && !(await stopWorker(worker))) return base(REAP_FAILURE);
    if (error instanceof RunError) return base({code: error.code, detail: error.message});
    return base({code: 'worker_failure', detail: 'The execution supervisor could not finish.'});
  }
}
