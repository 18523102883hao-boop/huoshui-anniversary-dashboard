import { createHash } from 'node:crypto';
import { access, writeFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { StoreError } from './store-utils.mjs';

export function createSessionRevocations(directory) {
  try {
    if (!directory || !isAbsolute(directory) || !statSync(directory).isDirectory()) throw new Error();
  } catch {
    throw new StoreError('NOT_CONFIGURED', '共享会话撤销目录尚未配置', 503);
  }
  function marker(token) {
    return join(directory, createHash('sha256').update(token).digest('hex'));
  }
  return {
    async has(token) {
      try {
        await access(marker(token));
        return true;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await access(directory);
        return false;
      }
    },
    async revoke(token) {
      await writeFile(marker(token), '', { mode: 0o600 });
    }
  };
}
