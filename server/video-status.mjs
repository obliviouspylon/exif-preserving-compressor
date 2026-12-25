// Whether the video tool (video/server.mjs) runs on this computer. The page
// cannot ask it: its policy allows requests to its own server only. The answer
// holds nothing else, because the video tool answers only its own computer.
import { get } from 'node:http';

export const VIDEO_APP_ID = 'exif-preserving-compressor-video';

export function videoRunning(port, { timeoutMs = 1500 } = {}) {
  return new Promise(resolve => {
    const req = get({ host: '127.0.0.1', port, path: '/api/status', timeout: timeoutMs }, async res => {
      try {
        let text = '';
        for await (const chunk of res) {
          text += chunk;
          if (text.length > 1000) break;
        }
        resolve(JSON.parse(text).app === VIDEO_APP_ID);
      } catch {
        resolve(false);
      }
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}
