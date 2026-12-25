// Starts the photo server and the video tool with one command:
//
//   npm run server [-- port of the photo server]
//
// They stay two programs. The photo server can be opened to other devices with
// HOST, while the video tool lists the folders of this computer and answers
// only this computer. When one cannot start or stops, the other goes on.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PROGRAMS = [
  { file: '../server/index.mjs', args: process.argv.slice(2), ended: 'The photo server is not running. The video page works without it.' },
  { file: '../video/server.mjs', args: [], ended: 'The video tool is not running. The photo page works without it.' },
];

let stopping = false;
const children = PROGRAMS.map(({ file, args, ended }) => {
  // Both programs stop when the channel to this one closes, so neither is left
  // running when this one is ended from outside.
  const child = spawn(process.execPath, [fileURLToPath(new URL(file, import.meta.url)), ...args], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
  child.on('exit', code => {
    if (stopping) return;
    process.exitCode = code || 1;
    if (children.some(c => c.exitCode === null && c.signalCode === null)) console.error(ended);
  });
  return child;
});

// Ctrl+C reaches both programs directly. This one waits until they have ended.
process.on('SIGINT', () => { stopping = true; process.exitCode = 0; });
process.on('SIGTERM', () => {
  stopping = true;
  process.exitCode = 0;
  children.forEach(c => { if (c.connected) c.disconnect(); });
});
