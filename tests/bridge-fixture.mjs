import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export async function testBridge(base, directory = process.env.TAB_PILOT_BRIDGE_DIR) {
  if (directory) return path.resolve(directory);
  const crx = path.join(base, 'bridge.crx');
  const url =
    'https://clients2.google.com/service/update2/crx?response=redirect&prodversion=160.0.0.0&acceptformat=crx3&x=id%3Dmmlmfjhmonkocbjadbfplnigmagldckm%26uc';
  await exec('curl', [
    '--fail',
    '--silent',
    '--show-error',
    '--location',
    '--max-time',
    '60',
    url,
    '-o',
    crx,
  ]);
  const bytes = await readFile(crx);
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    // Playwright Extension 0.7.0, Chrome Web Store, 2026-12-12.
    '5d917cdc64b849d9f431c6e217a458bd84207dc7f78a78b873ba05f804d2d8ad',
    'Web Store package changed. Review the official release or pass an unpacked extension directory.',
  );
  const zip = path.join(base, 'bridge.zip');
  await writeFile(zip, bytes.subarray(12 + bytes.readUInt32LE(8)));
  const extension = path.join(base, 'bridge');
  await mkdir(extension);
  await exec('unzip', ['-q', zip, '-x', '_metadata/*', '-d', extension]);
  return extension;
}
