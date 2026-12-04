#!/usr/bin/env node
import { access, chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    'extension-id': { type: 'string', default: 'loleaijdngmfpnaidlhlahnlajbepomf' },
    'manifest-dir': {
      type: 'string',
      default: path.join(homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts'),
    },
  },
});
const extensionId = values['extension-id'];
if (!/^[a-p]{32}$/.test(extensionId)) throw new Error('Chrome 扩展 ID 应为 32 个 a 到 p 的小写字母。');
const directory = path.resolve(values['manifest-dir']);
const binary = fileURLToPath(new URL('../host/dist/native.js', import.meta.url));
await access(binary, constants.R_OK).catch(() => {
  throw new Error('请先运行 npm run build:host。');
});
await mkdir(directory, { recursive: true, mode: 0o700 });
const host = 'com.tabpilot.host';
const launcher = path.join(directory, host + '.sh');
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const launcherTemp = launcher + '.' + randomUUID();
await writeFile(
  launcherTemp,
  '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(binary) + ' "$@"\n',
  { mode: 0o700 },
);
await chmod(launcherTemp, 0o700);
await rename(launcherTemp, launcher);
const manifest = path.join(directory, host + '.json');
const manifestTemp = manifest + '.' + randomUUID();
await writeFile(
  manifestTemp,
  JSON.stringify(
    {
      name: host,
      description: 'Tab Pilot local model and browser bridge',
      path: launcher,
      type: 'stdio',
      allowed_origins: ['chrome-extension://' + extensionId + '/'],
    },
    null,
    2,
  ) + '\n',
  { mode: 0o600 },
);
await rename(manifestTemp, manifest);
console.log('Native Messaging host 已注册于 ' + manifest);
