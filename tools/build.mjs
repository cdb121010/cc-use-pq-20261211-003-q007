
import { mkdir, lstat, rename, mkdtemp, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { loadImage } from '../src/elf/image.mjs';
import { buildDirectory } from '../src/probe/session.mjs';
import { need } from '../src/common.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = buildDirectory();
const pathTo = (part) => join(root, 'fixtures', 'native', part);
await mkdir(output, { recursive: true, mode: 0o700 });
const existing = await lstat(output);
need(existing.isDirectory() && !existing.isSymbolicLink() && existing.uid === process.getuid(),
    'build', '本地构建目录须为本用户拥有的普通目录。');
const staging = await mkdtemp(join(output, '.native-'));
const flags = ['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2'];
const names = ['candidate', 'legacy', 'drift', 'folded', 'solo'];
try {
    const probe = join(staging, 'probe');
    execFileSync('cc', [...flags, pathTo('probe.c'), '-ldl', '-o', probe], { stdio: 'inherit' });
    const sources = [
        [pathTo('meter.c'), 'dual.map', ['-DMODE=0']],
        [pathTo('meter.c'), 'legacy.map', ['-DMODE=1']],
        [pathTo('meter.c'), 'dual.map', ['-DMODE=2']],
        [pathTo('folded.c'), 'dual.map', []],
        [pathTo('solo.c'), 'solo.map', []],
    ];
    for (const [name, [source, script, definitions]] of names.map((name, index) => [name, sources[index]])) {
        const target = join(staging, name + '.so');
        execFileSync('cc', [...flags, ...definitions, '-fPIC', '-shared', '-Wl,--build-id=sha1',
            '-Wl,--version-script=' + pathTo(script), '-Wl,-soname,heat-meter.so',
            source, '-o', target], { stdio: 'inherit' });
        await loadImage(target);
        await rename(target, join(output, basename(target)));
    }
    await rename(probe, join(output, 'probe'));
    console.log(JSON.stringify({ build: basename(output), fixtures: names, path: dirname(output) }));
} finally {
    await rm(staging, { recursive: true, force: true });
}
