// Bundles src/ into public/js/. Run with: npm run build
// The built files are committed, so the server does not need to build anything.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/main.js'],
  bundle: true,
  splitting: true, // each provider SDK loads only when a call uses it
  format: 'esm',
  outdir: 'public/js',
  minify: true,
  sourcemap: false,
  target: ['es2020'],
  chunkNames: 'chunks/[name]-[hash]',
  logLevel: 'info',
});
