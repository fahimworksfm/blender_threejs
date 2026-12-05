import { defineConfig } from 'vite';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// Builds dist/sw.js from sw-template.js with the list of files to precache
// (built code + everything in public/: map data, 3D models, icons) and a version
// hash of their contents, so every deploy with changes becomes a new app version.
function serviceWorker() {
  const walk = (dir) =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
  return {
    name: 'the-spot-sw',
    apply: 'build',
    generateBundle(_, bundle) {
      const hash = createHash('sha256');
      const files = ['./'];
      for (const [name, chunk] of Object.entries(bundle)) {
        if (name.endsWith('.map')) continue;
        files.push(name);
        hash.update(name).update(chunk.code ?? chunk.source ?? '');
      }
      for (const p of walk('public')) {
        const name = relative('public', p).split('\\').join('/');
        if (name.startsWith('screenshots/')) continue; // only used by install dialogs
        // aerial photos: only the 2k copy is precached (phones use it, and it's the offline
        // fallback); desktops fetch the 4k one on demand and the worker caches it then
        if (/^textures\/.*(-4k\.jpg|\.json)$/.test(name)) continue;
        // the crew's real cars (1-2.5 MB each) load when someone with one parks; cached then
        if (/^models\/(real_|CREDITS)/.test(name)) continue;
        files.push(name);
        hash.update(name).update(readFileSync(p));
      }
      const source = readFileSync('sw-template.js', 'utf8')
        .replace('__VERSION__', hash.digest('hex').slice(0, 12))
        .replace('__PRECACHE__', JSON.stringify(files.filter((f) => f !== 'index.html')));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  };
}

// Relative base so the build works at https://<user>.github.io/<repo>/ without
// hard-coding the repo name.
export default defineConfig({
  base: './',
  build: { chunkSizeWarningLimit: 900 },
  plugins: [serviceWorker()],
});
