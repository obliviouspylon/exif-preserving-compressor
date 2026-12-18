// ---------------------------------
// WEB WORKER CLIENT MANAGER
// ---------------------------------
const worker = new Worker(new URL('../worker.js', import.meta.url));
const workerCallbacks = new Map();
let workerMsgId = 0;

worker.onmessage = function (e) {
  const { id, success, result, error } = e.data;
  const callback = workerCallbacks.get(id);
  if (!callback) return;

  workerCallbacks.delete(id);
  if (success) {
    callback.resolve(result);
  } else {
    callback.reject(new Error(error));
  }
};

export function runWorkerTask(action, payload, onId) {
  const id = workerMsgId++;
  if (onId) onId(id);
  return new Promise((resolve, reject) => {
    workerCallbacks.set(id, { resolve, reject });
    worker.postMessage({ id, action, payload });
  });
}

export function cancelWorkerTask(id) {
  if (id === undefined || id === null) return;
  if (workerCallbacks.has(id)) {
    const cb = workerCallbacks.get(id);
    cb.reject(new Error("Task cancelled"));
    workerCallbacks.delete(id);
    worker.postMessage({ action: 'cancel', payload: { id } });
  }
}
