// Matches the faces of an original with those of its new asset by position.
// Both show the same picture, so a face is in the same place in both.

// Two boxes are the same face when they share at least this part of the area
// they cover together.
const SAME_FACE = 0.4;

// The box in parts of the picture, because Immich may have measured the two
// photos at different sizes.
const box = f => ({
  x1: f.boundingBoxX1 / f.imageWidth, x2: f.boundingBoxX2 / f.imageWidth,
  y1: f.boundingBoxY1 / f.imageHeight, y2: f.boundingBoxY2 / f.imageHeight,
});

export function overlap(a, b) {
  const [p, q] = [box(a), box(b)];
  const shared = Math.max(0, Math.min(p.x2, q.x2) - Math.max(p.x1, q.x1)) * Math.max(0, Math.min(p.y2, q.y2) - Math.max(p.y1, q.y1));
  const area = r => (r.x2 - r.x1) * (r.y2 - r.y1);
  const all = area(p) + area(q) - shared;
  return all > 0 ? shared / all : 0;
}

const personOf = f => f.person?.id ?? null;

// Returns the changes that give the new asset the people of the original:
// assign: [{ faceId, personId }] for faces Immich found and named otherwise or
// not at all, add: [face of the original] for faces it did not find.
export function comparePeople(source, target) {
  const pairs = [];
  for (const s of source) {
    for (const t of target) {
      const share = overlap(s, t);
      // Two faces can be in one place. Then the ones with the same person pair up.
      if (share >= SAME_FACE) pairs.push({ s, t, rank: share + (personOf(s) === personOf(t) ? 1 : 0) });
    }
  }
  pairs.sort((a, b) => b.rank - a.rank);
  const partner = new Map();
  const taken = new Set();
  for (const { s, t } of pairs) {
    if (partner.has(s) || taken.has(t)) continue;
    partner.set(s, t);
    taken.add(t);
  }
  const named = source.filter(personOf);
  const people = new Set(named.map(personOf));
  return {
    assign: named.filter(s => partner.has(s) && personOf(partner.get(s)) !== personOf(s)).map(s => ({ faceId: partner.get(s).id, personId: personOf(s) })),
    add: named.filter(s => !partner.has(s)),
    // Immich stores all faces of a photo together, so one shows it has looked.
    searched: target.some(f => f.sourceType === 'machine-learning'),
    expected: source.some(f => f.sourceType === 'machine-learning'),
    // A face about to be assigned to someone else is not an extra person.
    extra: target.filter(t => personOf(t) && !people.has(personOf(t)) && !named.some(s => partner.get(s) === t)).length,
  };
}
