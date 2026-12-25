import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PROJECT_ROOT } from '../server/storage.mjs';
import { installedPython } from '../server/runtime.mjs';
import { run, digest } from './process.mjs';
import { findNpm } from './web.mjs';

process.chdir(PROJECT_ROOT);
const build = path.join(PROJECT_ROOT, 'build');
await mkdir(build, { recursive: true });
const stage = await mkdtemp(path.join(build, 'stage-'));
const archive = path.join(build, 'bili-multiview.zip');
try {
  for (const file of ['package.json', 'package-lock.json']) await copyFile(file, path.join(stage, file));
  // A clean install prevents local edits, dev dependencies or credentials
  // in the working tree from entering the archive.
  await run(
    process.execPath,
    [
      findNpm(),
      'ci',
      '--omit=dev',
      '--omit=optional',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--prefer-offline',
    ],
    { cwd: stage, timeout: 600000 },
  );
  await run(installedPython(), ['-I', '-X', 'utf8', 'scripts/package_viewer.py', stage, archive]);
  const hash = await digest(archive);
  const record = hash + '  ' + path.basename(archive) + '\n';
  await writeFile(archive + '.sha256', record);
  console.log(record.trim());
} finally {
  await rm(stage, { recursive: true, force: true, maxRetries: 3 });
}
