const y = require('yauzl');
const zip = process.argv[2];
y.open(zip, { lazyEntries: true }, (e, z) => {
  if (e) { console.log('ERR', e.message); return; }
  let n = 0; const links = []; const exes = [];
  z.on('entry', (en) => {
    const full = (en.externalFileAttributes >>> 16) & 0o170000;
    const p = en.fileName;
    if (full === 0o120000) links.push(p);
    else if (full === 0o100000 && ((en.externalFileAttributes >>> 16) & 0o111)) exes.push(p);
    n++;
    if (n === z.entryCount) {
      console.log('entries', n);
      console.log('symlinks', links.length);
      links.slice(0, 5).forEach((l) => console.log('  L', l));
      console.log('exec files', exes.length);
      exes.filter((p) => /MacOS|sidecar|Resources\/bin/.test(p)).forEach((p) => console.log('  X', p));
      z.close();
    }
    z.readEntry();
  });
  z.readEntry();
});
