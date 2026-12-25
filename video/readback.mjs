// Compares the metadata of the original and the new file with ExifTool (spec,
// Phase 5 section 5.5, step 8). Every difference counts unless the tag
// describes how the video is stored. Free and Skip are padding: listBoxes()
// blocks a skip box that holds data. validate.mjs checks the frames, their
// times and the picture size.
import { runExifTool } from '../server/exiftool.mjs';
import { ToolError } from './tools.mjs';

const STORAGE = new RegExp([
  '^(SourceFile|ExifTool:|System:|File:)',
  ':(MediaData\\w*|\\w*Bitrate|BufferSize|(Major|Compatible)Brands?|MinorVersion|TimeScale|MediaTimeScale|CompressorI[Dd]|CompressorName|Encoder|VideoFieldOrder|VideoFrameRate|ColorProfiles|Free|Skip|Wide)$',
  ':(MediaDuration|SampleT\\w+|SampleS\\w+|SampleG\\w+|SyncSampleTable|ChunkOffset\\w*|TimeToSample\\w*|CompositionTime\\w*|CompositionToDecode\\w*|IdependentAndDisposableSamples|PartialSyncSamples)$',
  ':(AVCConfiguration|HEVCConfiguration|AV1Configuration\\w*|Unknown_(hvcC|avcC|av1C|esds|edts|sgpd|sbgp|sdtp|cslg|iods|btrt))$',
].join('|'));
// How a .mov file describes its sound and its encoder. validate.mjs compares
// the channels, the sample rate and the sound itself.
const QUICKTIME = /^Track\d+:(VendorID|AudioChannels|PurchaseFileFormat|LayoutFlags|Unknown_mp4a)$/;
// Tags that change a little because the new file counts time in other units.
const SECONDS = /:(\w*Duration|PreviewTime|PosterTime|SelectionTime|CurrentTime)$/;

const same = (key, a, b) => {
  if (JSON.stringify(a) === JSON.stringify(b)) return true;
  if (SECONDS.test(key)) return Math.abs(Number(a) - Number(b)) <= 0.1;
  return false;
};

// ExifTool numbers repeated tags ("Copy1") in the order of the file, which can
// differ, so the values of one name are compared as a set.
function byName(tags) {
  const names = new Map();
  for (const [key, value] of Object.entries(tags)) {
    const name = key.replace(/:Copy\d+(?=:)/, '');
    if (!STORAGE.test(name) && !QUICKTIME.test(name)) names.set(name, [...(names.get(name) ?? []), value]);
  }
  return names;
}

// A .mov file has a second handler in each track, which says that the data is
// in the file itself. An MP4 file has no such entry.
function isDataHandler(before, name, value) {
  const [track, tag] = name.split(':');
  if (!before.get(`${track}:HandlerClass`)?.includes('dhlr')) return false;
  if (tag === 'HandlerClass') return value === 'dhlr';
  if (tag === 'HandlerType') return ['url ', 'alis', 'rsrc'].includes(value);
  if (tag === 'HandlerDescription') return /data ?handler/i.test(value);
  return tag === 'HandlerVendorID' && before.get(name).length > 1;
}

// The names of the original's tags that are missing or different.
export function changedTags(original, output) {
  const before = byName(original);
  const after = byName(output);
  return [...before].filter(([name, values]) => {
    const left = [...(after.get(name) ?? [])];
    return values.some(value => {
      const at = left.findIndex(other => same(name, value, other));
      if (at >= 0) left.splice(at, 1);
      return at < 0 && !isDataHandler(before, name, value);
    });
  }).map(([name]) => name);
}

// The path goes through stdin as UTF-8: on Windows, Perl cannot read other
// alphabets from its arguments.
export async function readTags(tools, file) {
  const args = ['-charset', 'filename=utf8', '-j', '-G1:4', '-a', '-n', '-u', '-b', file];
  const r = await runExifTool(tools.exiftool, ['-@', '-'], `${args.join('\n')}\n`, 180_000, { outputLimit: 512 * 1024 * 1024 });
  if (r.spawnError || r.timedOut || r.tooLarge || r.code !== 0) throw new ToolError('ExifTool could not read the metadata of the video.');
  return JSON.parse(r.stdout.toString('utf8'))[0];
}
