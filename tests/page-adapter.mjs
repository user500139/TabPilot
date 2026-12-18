import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

// Both disposable test extensions replace the WXT worker. Bundle the same
// isolated-world entry as WXT without relying on an earlier production build.
export async function buildPageAdapter(entry, outDir) {
  const kernel = fileURLToPath(new URL('../extension/entrypoints/page-kernel.ts', import.meta.url));
  const main = join(dirname(entry), 'kernel-entry.ts');
  await writeFile(main, `import script from ${JSON.stringify(kernel)}; script.main();`);
  for (const [source, format, file] of [[entry, 'es', 'worker.js'], [main, 'iife', 'page-kernel.js']]) {
    await build({
      configFile: false,
      logLevel: 'error',
      build: {
        target: 'esnext',
        minify: false,
        outDir,
        emptyOutDir: false,
        lib: { name: 'TabPilotFixture', entry: source, formats: [format], fileName: () => file },
      },
    });
  }
}
