import { parentPort } from 'node:worker_threads';
import { ssimulacra2 } from '../static/js/ssimulacra2.js';

parentPort.on('message', ({ a, b, width, height }) => {
  parentPort.postMessage(ssimulacra2(new Uint8ClampedArray(a), new Uint8ClampedArray(b), width, height, false).score);
});
