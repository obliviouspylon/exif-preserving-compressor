// Stacks (A13). The new photo joins the stack of the original with
// PUT /assets/copy. When the original is the main photo of the stack, the new
// one takes that place, because Immich hides a whole stack from the timeline
// while its main photo is in the trash.
//
// The original stays in the stack, so restoring it brings it back there.
// How Immich v4.0.0 handles stacks is in docs/phase3/a13-stacks.md.
import { STACK_PERMISSIONS, missingPermissions } from './permissions.js';
import { isGone } from './steps.js';

const has = (stack, assetId) => stack.assets.some(a => a.id === assetId);

// When a photo is deleted for good, Immich counts the main photo and the other
// members on the timeline, but not archived ones. With fewer than two left it
// takes the stack apart. newId: the new photo, once it is in the stack. Before
// that the original stands for it, because both have the same visibility.
export function fallsApart(stack, originalId, newId = null) {
  // With no other photo in the stack, nothing is lost.
  if (!stack.assets.some(a => a.id !== originalId && a.id !== newId)) return false;
  const joined = newId !== null && has(stack, newId);
  const main = joined && stack.primaryAssetId === originalId ? newId : stack.primaryAssetId;
  return !stack.assets.some(a => a.visibility === 'timeline' && a.id !== main && !(joined && a.id === originalId));
}

// The stack of an original before anything is sent: { stack, problem }, null
// and null for a photo without one. The asset itself names its stack only
// while another member is on the timeline, so an archived stack has to be
// looked up. Without stack.read only the named ones are known.
export async function findStack(client, asset, { signal } = {}) {
  const missing = missingPermissions(client.state().permissions, Object.keys(STACK_PERMISSIONS));
  const lacksKey = `It is in a stack. To keep it there, the API key also needs: ${missing.join(', ')}.`;
  if (asset.stack && missing.length) return { stack: null, problem: lacksKey };
  if (missing.includes('stack.read')) return { stack: null, problem: null };
  let stack;
  if (asset.stack) stack = await client.stack(asset.stack.id, { signal });
  else if (asset.visibility === 'archive') stack = (await client.stacks({ signal })).find(s => s.primaryAssetId === asset.id || has(s, asset.id));
  else [stack] = await client.stacks({ primaryAssetId: asset.id, signal });
  if (!stack) return { stack: null, problem: null };
  if (missing.length) return { stack: null, problem: lacksKey };
  if (fallsApart(stack, asset.id)) {
    return { stack: null, problem: 'It is in a stack with archived photos. Immich would take that stack apart when it deletes the original from the trash.' };
  }
  return { stack, problem: null };
}

// The stack in the journal as it is now, or null when it is gone or the photo
// had none.
export async function stackNow(client, job, { signal } = {}) {
  const id = job.snapshot?.stack?.id;
  if (!id) return null;
  try {
    return await client.stack(id, { signal });
  } catch (err) {
    if (isGone(err)) return null;
    throw err;
  }
}

// What the new photo still lacks: { join, main, problem }. from, to: the two
// assets. stack: from stackNow().
export function compareStack(from, to, stack, job) {
  const none = { join: false, main: false, problem: null };
  const problem = text => ({ ...none, problem: text });
  const id = job.snapshot?.stack?.id ?? null;
  if (from.stack && from.stack.id !== id) return problem('The original is in another stack than before. Take it out of that stack in Immich, then check again.');
  if (to.stack && to.stack.id !== id) return problem('The new photo is in another stack than the original.');
  if (!id) return none;
  // The user took the stack apart, or took the original out of it.
  if (!from.isTrashed && !from.stack && !(stack && has(stack, from.id))) return none;
  if (!stack) return from.isTrashed ? none : problem('The stack of the original is no longer in Immich.');
  if (!from.isTrashed && has(stack, from.id) && fallsApart(stack, from.id, to.id)) return problem('The other photos of the stack are archived now, so Immich would take the stack apart later.');
  return { ...none, join: !has(stack, to.id), main: stack.primaryAssetId === from.id };
}

// Adds the new photo to the stack. Immich v4.0.0 deletes the stack when both
// photos are in it already, so this looks right before the request.
export async function joinStack(client, stackId, sourceId, targetId, { signal } = {}) {
  const [source, target, stack] = await Promise.all([client.asset(sourceId, { signal }), client.asset(targetId, { signal }), client.stack(stackId, { signal })]);
  if (has(stack, targetId)) return;
  if (target.stack || (source.stack && source.stack.id !== stackId) || !has(stack, sourceId)) {
    throw Object.assign(new Error('The stack changed in Immich.'), { status: 409 });
  }
  await client.copyStack(sourceId, targetId);
}
