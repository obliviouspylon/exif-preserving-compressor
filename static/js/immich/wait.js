// Waits, and rejects with AbortError as soon as the signal stops it.
export const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const stop = () => {
    clearTimeout(timer);
    reject(new DOMException('Stopped', 'AbortError'));
  };
  if (signal?.aborted) return stop();
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', stop);
    resolve();
  }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});
