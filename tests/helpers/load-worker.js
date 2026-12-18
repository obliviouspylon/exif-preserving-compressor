// Loads static/worker.js into a Node vm context so tests can call its pure
// metadata functions. worker.js is a classic worker script, so its top-level
// function declarations become properties of the context.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const source = readFileSync(fileURLToPath(new URL('../../static/worker.js', import.meta.url)), 'utf8');

export function loadWorker() {
  const context = {
    self: {},
    Blob,
    DataView,
    Uint8Array,
    ArrayBuffer,
    TextDecoder,
    TextEncoder,
    importScripts() {
      throw new Error('importScripts is not available in unit tests');
    },
    console,
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'worker.js' });
  return context;
}

// Copies a Node Buffer into a standalone ArrayBuffer.
export function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}
