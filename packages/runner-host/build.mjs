// Bundles the session host into one file, for the runner's image and release:
//   node build.mjs [outfile]     (default: ../runner/dist/host.mjs)
// It takes the runtime's source, so no Node build of the runtime is needed first.
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));

export async function buildHost(outfile = join(here, '../runner/dist/host.mjs')) {
  await build({
    entryPoints: [join(here, 'src/main.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    conditions: ['node', 'import'],
    alias: { '@nimbalyst/runtime': join(here, '../runtime/src') },
    // Dependencies that are CommonJS call require().
    banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
    logLevel: 'warning',
  });
  return outfile;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(`built ${await buildHost(process.argv[2])}`);
}
