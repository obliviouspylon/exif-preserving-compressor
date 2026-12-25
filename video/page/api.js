// Calls to the video server.
async function answer(response) {
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.message || `The video server answered with status ${response.status}.`);
  return body;
}

const unreachable = () => { throw new Error('The video server does not answer. Is it still running?'); };

export const get = (path, signal) => fetch(`/api/${path}`, { signal }).catch(unreachable).then(answer);

export const post = (route, body) => fetch(`/api/${route}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Video-Tool': '1' },
  body: JSON.stringify(body),
}).catch(unreachable).then(answer);

export const mediaUrl = (kind, id, version, frame) => `/api/${kind}/${id}/${version}${frame === undefined ? '' : `?frame=${frame}`}`;
