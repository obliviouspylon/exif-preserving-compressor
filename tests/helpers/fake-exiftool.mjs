// Stands in for ExifTool in tests/unit/exiftool.test.js. The first argument
// picks the behaviour; the rest are ExifTool's own arguments.
const [mode, ...args] = process.argv.slice(2);
const chunks = [];
process.stdin.on('data', c => chunks.push(c));
process.stdin.on('end', () => {
  const input = Buffer.concat(chunks);
  if (mode === 'hang') return setTimeout(() => {}, 60_000);
  if (args[0] === '-ver') {
    if (mode === 'not-exiftool') return process.stdout.write('usage: something else\n');
    if (mode === 'missing-module') {
      process.stderr.write("Can't locate Digest/SHA.pm in @INC (you may need to install the Digest::SHA module)\n");
      return process.exit(2);
    }
    return process.stdout.write(mode === 'old' ? '12.40\n' : mode === 'newer' ? '14.01\n' : '13.70\n');
  }
  const write = args.some(a => a.startsWith('-Artist='));
  if (write) {
    if (mode === 'warning') process.stderr.write('Warning: [minor] Something odd - -\n');
    return process.stdout.write(Buffer.concat([input, Buffer.from(`ARTIST=${args.find(a => a.startsWith('-Artist=')).slice(8)}`)]));
  }
  const text = input.toString('latin1');
  const m = text.match(/ARTIST=(.*)$/);
  process.stdout.write(mode === 'wrong-read' ? 'something else\n' : `${m ? m[1] : ''}\n`);
});
