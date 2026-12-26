// HDR10+ data: finding it in HEVC frames and writing it into AV1 frames.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { av1Payload, hevcPayload, insertPayload, parseObus, samePayloads, seiPayloads } from '../../video/hdr10plus.mjs';

const DATA = Buffer.from('b5003c00010401400000000300000100', 'hex');
const MORE = Buffer.from('b500310001', 'hex'); // T.35 data of someone else
// One SEI unit with the bytes HEVC inserts after two zeros.
function sei(...messages) {
  const plain = Buffer.concat([...messages.map(([type, data]) => Buffer.concat([Buffer.from([type]), Buffer.from(data.length >= 255 ? [255, data.length - 255] : [data.length]), data])), Buffer.from([0x80])]);
  const out = [39 << 1, 1];
  let zeros = 0;
  for (const x of plain) {
    if (zeros === 2 && x <= 3) { out.push(3); zeros = 0; }
    out.push(x);
    zeros = x === 0 ? zeros + 1 : 0;
  }
  return Buffer.from(out);
}
const unit = nal => { const n = Buffer.alloc(4); n.writeUInt32BE(nal.length); return Buffer.concat([n, nal]); };
const PICTURE = unit(Buffer.concat([Buffer.from([1 << 1, 1]), Buffer.alloc(5000, 7)]));

test('HEVC: the data is found between other messages, without the inserted bytes', () => {
  const nal = sei([137, Buffer.alloc(24)], [4, MORE], [5, Buffer.alloc(300, 1)], [4, DATA]);
  assert.ok(nal.includes(Buffer.from('00000300', 'hex')), 'the test data needs inserted bytes');
  assert.deepEqual(seiPayloads(nal), [DATA]);
  const sample = Buffer.concat([unit(sei([4, MORE])), unit(nal), PICTURE]);
  assert.deepEqual(hevcPayload(sample, 4), DATA);
  assert.equal(hevcPayload(PICTURE, 4), null);
});

test('HEVC: a part of a frame is enough when it holds the data, and asks for more when not', () => {
  const sample = Buffer.concat([unit(sei([4, DATA])), PICTURE]);
  assert.deepEqual(hevcPayload(sample.subarray(0, 100), 4, sample.length), DATA);
  assert.equal(hevcPayload(sample.subarray(0, 20), 4, sample.length), undefined);
});

test('HEVC: data that is there twice or damaged is refused', () => {
  assert.throws(() => hevcPayload(Buffer.concat([unit(sei([4, DATA], [4, DATA])), PICTURE]), 4), /twice/);
  assert.throws(() => seiPayloads(Buffer.from([39 << 1, 1, 4, 200, 1, 2, 3])), /damaged/);
  const cut = unit(sei([4, DATA]));
  assert.throws(() => hevcPayload(cut.subarray(0, 20), 4), /damaged/);
});

const obu = (type, bytes) => Buffer.concat([Buffer.from([type << 3 | 2, bytes.length]), bytes]);

test('AV1: the data goes right before the last frame, and is read back', () => {
  const [sequence, hidden, shown] = [obu(1, Buffer.from([1])), obu(6, Buffer.alloc(50, 2)), obu(6, Buffer.alloc(60, 3))];
  const sample = insertPayload(Buffer.concat([sequence, hidden, shown]), DATA);
  assert.deepEqual(parseObus(sample).map(o => o.type), [1, 6, 5, 6]);
  assert.deepEqual(av1Payload(sample), DATA, 'also when it ends with zeros');
  assert.equal(av1Payload(Buffer.concat([sequence, shown])), null);
  // A frame that only shows an earlier one.
  assert.deepEqual(parseObus(insertPayload(obu(3, Buffer.from([0x80])), DATA)).map(o => o.type), [5, 3]);
  // A last part without a size field.
  const open = Buffer.concat([Buffer.from([6 << 3]), Buffer.alloc(40, 4)]);
  assert.deepEqual(av1Payload(insertPayload(open, DATA)), DATA);
  // Data over 127 bytes needs a longer size field.
  const long = Buffer.concat([DATA, Buffer.alloc(200, 9)]);
  assert.deepEqual(av1Payload(insertPayload(shown, long)), long);
  assert.throws(() => insertPayload(sequence, DATA), /no picture/);
  assert.throws(() => insertPayload(shown.subarray(0, 20), DATA), /damaged/);
});

test('payloads are compared frame by frame', () => {
  assert.ok(samePayloads([DATA, null], [Buffer.from(DATA), null]));
  for (const other of [[DATA], [null, DATA], [MORE, null], [DATA, DATA]]) assert.ok(!samePayloads([DATA, null], other));
});
