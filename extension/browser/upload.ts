// Only the trusted panel can supply this side channel, when confirming a pending
// upload. Never add file names, bytes or paths to model arguments or receipts.
export interface Attachment { name: string; type: string; data: string }
const totalLimit = 16 * 1024 * 1024;

export async function selectedFiles(files: FileList | null): Promise<Attachment[]> {
  const list = Array.from(files ?? []);
  if (!list.length) throw new Error('请先选择要上传的文件');
  if (list.length > 20 || list.reduce((n, f) => n + f.size, 0) > totalLimit)
    throw new Error('每次最多选择 20 个文件，总大小不超过 16 MiB');
  return Promise.all(list.map(async file => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const chunks = [];
    for (let i = 0; i < bytes.length; i += 16384)
      chunks.push(String.fromCharCode(...bytes.subarray(i, i + 16384)));
    return { name: file.name, type: file.type, data: btoa(chunks.join('')) };
  }));
}

export function validFiles(files: unknown): files is Attachment[] {
  return Array.isArray(files) && !!files.length && files.length <= 20 &&
    files.every(f => f && typeof f.name === 'string' && !!f.name && !/[\/\\\0]/.test(f.name) &&
      typeof f.type === 'string' && typeof f.data === 'string') &&
    files.reduce((n, f) => n + f.data.length, 0) <= Math.ceil(totalLimit / 3) * 4 + 80;
}
