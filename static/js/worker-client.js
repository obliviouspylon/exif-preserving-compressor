// ---------------------------------
// WEB WORKER CLIENT MANAGER
// ---------------------------------
// The page's shared worker, and one worker per optimizer run (WorkerClient).
export class WorkerClient {
  constructor() {
    this.worker = new Worker(new URL('../worker.js', import.meta.url));
    this.callbacks = new Map();
    this.nextId = 0;
    this.worker.onmessage = e => {
      const { id, success, result, error } = e.data;
      const callback = this.callbacks.get(id);
      if (!callback) return;
      this.callbacks.delete(id);
      if (success) callback.resolve(result);
      else callback.reject(new Error(error));
    };
  }

  run(action, payload, onId) {
    const id = this.nextId++;
    if (onId) onId(id);
    return new Promise((resolve, reject) => {
      this.callbacks.set(id, { resolve, reject });
      this.worker.postMessage({ id, action, payload });
    });
  }

  cancel(id) {
    const callback = this.callbacks.get(id);
    if (!callback) return;
    callback.reject(new Error('Task cancelled'));
    this.callbacks.delete(id);
    this.worker.postMessage({ action: 'cancel', payload: { id } });
  }

  // Stops the worker at once, also in the middle of an encode, and frees its
  // memory.
  dispose() {
    this.worker.terminate();
    for (const callback of this.callbacks.values()) callback.reject(new Error('Task cancelled'));
    this.callbacks.clear();
  }
}

const shared = new WorkerClient();

export function runWorkerTask(action, payload, onId) {
  return shared.run(action, payload, onId);
}

export function cancelWorkerTask(id) {
  if (id === undefined || id === null) return;
  shared.cancel(id);
}
