import { BlobReader, ZipReader } from '@zip.js/zip.js';

const limit = 16 * 1024 * 1024;

export async function readArchive(file: File, select: (path: string) => boolean) {
  if (file.size > limit) throw new Error('Archive exceeds 16 MiB.');
  const zip = new ZipReader(new BlobReader(file), { useWebWorkers: false });
  const files = new Map<string, Uint8Array>();
  const names = new Set<string>();
  let remaining = limit;
  try {
    for await (const entry of zip.getEntriesGenerator()) {
      const path = entry.filename.normalize('NFC');
      const key = path.toLowerCase();
      const segments = path.replace(/\/$/, '').split('/');
      if (names.size >= 1024 || names.has(key) || entry.encrypted || entry.symlink ||
          path.length > 512 || /[\\:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(path) ||
          segments.some(s => !s || /[. ]$/.test(s) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s))) {
        throw new Error('Unsafe, duplicate or unsupported archive entry.');
      }
      names.add(key);
      if (entry.directory || !select(path)) continue;
      if (entry.uncompressedSize > remaining) throw new Error('Expanded archive exceeds 16 MiB.');
      const bytes = new Uint8Array(entry.uncompressedSize);
      let offset = 0;
      await entry.getData(new WritableStream<Uint8Array>({
        write(chunk) {
          if (offset + chunk.length > bytes.length) throw new Error('Archive size mismatch.');
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
      }), { checkSignature: true, checkOverlappingEntry: true });
      if (offset !== bytes.length) throw new Error('Incomplete archive.');
      remaining -= offset;
      files.set(path, bytes);
    }
    return files;
  } finally {
    await zip.close();
  }
}

export async function skillFiles(file: File) {
  const files = await readArchive(file, name => !name.startsWith('__MACOSX/') && !name.endsWith('.DS_Store'));
  const roots = [...files.keys()].filter(name => /(^|\/)SKILL\.md$/.test(name));
  if (roots.length !== 1) throw new Error('Expected exactly one SKILL.md.');
  const root = roots[0].slice(0, -'SKILL.md'.length);
  const paths = new Set<string>();
  return [...files].map(([path, bytes]) => {
    const relative = path.slice(root.length).replace(/^files\//, '').toLowerCase();
    if (!path.startsWith(root) || paths.has(relative) || /(^|\/)(\.env(\.|$)|\.git(\/|$)|id_rsa$)|\.(pem|key|pfx)$/i.test(path)) {
      throw new Error('Conflicting, private or unrelated skill files.');
    }
    paths.add(relative);
    let binary = bytes.includes(0);
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { binary = true; }
    if (path === roots[0] && binary) throw new Error('SKILL.md must be UTF-8 text.');
    const item = new File([new Uint8Array(bytes)], path.split('/').pop()!,
      { type: binary ? 'application/octet-stream' : 'text/plain' });
    Object.defineProperty(item, 'webkitRelativePath', { value: path });
    return item;
  });
}
