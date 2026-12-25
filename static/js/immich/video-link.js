// The "Replace videos" panel of the start page. Videos are compressed by the
// video tool, a program with a page of its own, so this only finds and opens
// that page. The API key is never passed along.
import { onServerInfo } from './server-status.js';

const DEFAULT_PORT = 8081;
const $ = id => document.getElementById(id);
let inServerMode = false;

const TEXTS = {
  checking: 'Looking for the video tool.',
  running: 'The video tool is running.',
  unseen: 'The photo server did not find the video tool on its computer. Start it as shown below. If the photo server runs in Docker or on another computer, it cannot see the video tool, so open the page anyway.',
  'browser-only': 'This page cannot see whether the video tool is running. Start it as shown below, then open its page.',
};

function render(status, port = DEFAULT_PORT) {
  $('video-status').textContent = TEXTS[status];
  $('video-status').dataset.status = status;
  $('video-open-link').href = `http://localhost:${port}/#immich`;
  $('video-start').open = status !== 'running' && status !== 'checking';
}

export async function checkVideoTool() {
  if (!inServerMode) return render('browser-only');
  render('checking');
  try {
    const res = await fetch('api/video-status', { credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000) });
    const { running, port } = await res.json();
    render(running === true ? 'running' : 'unseen', Number.isInteger(port) ? port : DEFAULT_PORT);
  } catch {
    render('unseen');
  }
}

$('video-check-btn').addEventListener('click', checkVideoTool);
onServerInfo(info => {
  inServerMode = info.mode !== 'browser-only';
  if (!$('source-video').hidden) checkVideoTool();
});
