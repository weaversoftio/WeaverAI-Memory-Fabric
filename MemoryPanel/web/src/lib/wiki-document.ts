const rich = /\.(pdf|docx|pptx|xlsx)$/i;
const maxBytes = 16 * 1024 * 1024;
const maxText = 2_000_000;
export const wikiFilename = (file: File) => rich.test(file.name) ? file.name + '.txt' : file.name;

export async function wikiText(file: File) {
  if (!rich.test(file.name)) return file.text();
  if (file.size > maxBytes) throw new Error('Document exceeds 16 MiB.');
  let text = '';
  function add(line: string) {
    if (text.length + line.length >= maxText) throw new Error('Document text exceeds the import limit.');
    text += line + '\n';
  }
  if (/\.pdf$/i.test(file.name)) {
    const pdf = await import('pdfjs-dist');
    pdf.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).href;
    const task = pdf.getDocument({ data: new Uint8Array(await file.arrayBuffer()),
      useSystemFonts: false, disableFontFace: true, enableXfa: false, stopAtErrors: true });
    try {
      const doc = await task.promise;
      if (doc.numPages > 300) throw new Error('PDF exceeds 300 pages.');
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const content = await page.getTextContent();
        add(content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join(''));
        page.cleanup();
      }
    } finally { await task.destroy(); }
  } else {
    const { readArchive } = await import('./bounded-archive');
    const pattern = /\.docx$/i.test(file.name) ? /^word\/document\.xml$/ :
      /\.pptx$/i.test(file.name) ? /^ppt\/slides\/slide\d+\.xml$/ : /^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/;
    const files = await readArchive(file, path => pattern.test(path));
    function xml(path: string) {
      const source = new TextDecoder('utf-8', { fatal: true }).decode(files.get(path));
      if (/<!DOCTYPE|<!ENTITY/i.test(source)) throw new Error('Unsafe document XML.');
      const doc = new DOMParser().parseFromString(source, 'application/xml');
      if (doc.querySelector('parsererror')) throw new Error('Invalid document XML.');
      return doc;
    }
    const nodes = (node: Document | Element, tag: string) => Array.from(node.getElementsByTagNameNS('*', tag));
    const runs = (node: Element) => nodes(node, 't').map(t => t.textContent).join('');
    const table = 'xl/sharedStrings.xml';
    const shared = files.has(table) ? nodes(xml(table), 'si').map(runs) : [];
    files.delete(table);
    for (const path of [...files.keys()].sort((a,b) => a.localeCompare(b, 'en', { numeric: true }))) {
      const doc = xml(path);
      if (path.startsWith('xl/')) {
        for (const row of nodes(doc, 'row')) {
          let line = '';
          for (const cell of nodes(row, 'c')) {
            const value = nodes(cell, 'v')[0]?.textContent ?? '';
            line += (cell.getAttribute('t') === 's' ? shared[Number(value)] ?? '' : runs(cell) || value) + '\t';
            if (line.length > maxText) throw new Error('Spreadsheet row too large.');
          }
          add(line);
        }
      } else {
        for (const paragraph of nodes(doc, 'p')) add(runs(paragraph));
      }
    }
  }
  if (!text.trim()) throw new Error('No readable text found.');
  return text;
}

// Only public raw documents. No server-side fetching or forwarded credentials.
export async function publicWikiSource(input: string) {
  const url = new URL(input.trim());
  if (url.origin !== 'https://raw.githubusercontent.com' || url.username || url.password ||
      url.search || url.hash || !/^\/[\w.-]+\/[\w.-]+\/[\w.-]+\/[\w./-]+\.(md|markdown|txt)$/i.test(url.pathname)) {
    throw new Error('Use a public raw GitHub Markdown or text file URL.');
  }
  const response = await fetch(url, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(15000) });
  if (!response.ok || !response.body) throw new Error('Could not load document.');
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxText) throw new Error('Remote document exceeds 2 MB.');
      chunks.push(new Uint8Array(value));
    }
  } finally { await reader.cancel(); }
  return new File(chunks, url.pathname.split('/').pop()!, { type: 'text/plain' });
}
