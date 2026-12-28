import { promisify } from 'node:util';
import yauzl from 'yauzl';
import { SaxesParser } from 'saxes';

const openZip = promisify(yauzl.fromBuffer);

function xmlText(xml, strings) {
  let output = '', cell = '', type = '', collecting = false, shared = '';
  const parser = new SaxesParser({ xmlns: true });
  parser.on('doctype', () => { throw new Error('不支持带 DTD 的文档'); });
  parser.on('opentag', tag => {
    if (tag.local === 'c') type = tag.attributes.t?.value;
    if (['v','t'].includes(tag.local)) {
      cell = '';
      collecting = true;
    }
  });
  parser.on('text', value => { if (collecting) cell += value; });
  parser.on('closetag', ({ local }) => {
    if (local === 'v' || local === 't') {
      collecting = false;
      const value = type === 's' && local === 'v' ? strings?.[Number(cell)] || '' : cell;
      if (strings) output += value;
      else shared += value;
    }
    if (local === 'si' && !strings) {
      output += shared + '\0';
      shared = '';
    }
    if (local === 'c' || local === 'tab') output += '\t';
    if (['row','p','br'].includes(local)) output += '\n';
    if (output.length > 800000) throw new Error('文档内容过长');
  });
  parser.write(xml).close();
  return output;
}

async function office(bytes, ext) {
  const zip = await openZip(bytes, { lazyEntries: true, autoClose: false });
  try {
    if (zip.entryCount > 3000) throw new Error('文档内部文件过多');
    const select = {
      docx: /^word\/document\.xml$/,
      pptx: /^ppt\/slides\/slide\d+\.xml$/,
      xlsx: /^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/,
    }[ext];
    const pages = new Map();
    let total = 0;
    for await (const entry of zip.eachEntry()) {
      if (!select.test(entry.fileName)) continue;
      total += entry.uncompressedSize;
      if (total > 12000000 || entry.isEncrypted()) throw new Error('文档过大或已加密');
      const stream = await promisify(zip.openReadStream.bind(zip))(entry);
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      pages.set(entry.fileName, Buffer.concat(chunks).toString('utf8'));
    }
    const shared = 'xl/sharedStrings.xml';
    const strings = pages.has(shared) ? xmlText(pages.get(shared)).split('\0') : [];
    pages.delete(shared);
    return [...pages.keys()].sort((a,b)=>a.localeCompare(b,'en',{numeric:true}))
      .map(k => xmlText(pages.get(k), strings)).join('\n\n');
  } finally {
    zip.close();
  }
}

async function pdf(bytes, images) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, useSystemFonts: false,
    disableFontFace: true, maxImageSize: 16000000, verbosity: 0 });
  const pages = [];
  try {
    const doc = await task.promise;
    if (doc.numPages > 100) throw new Error('请分批上传 PDF，每份最多 100 页');
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const text = content.items.map(v => (v.str || '') + (v.hasEOL ? '\n' : ' ')).join('').trim();
      if (text) pages.push('第 ' + i + ' 页\n' + text);
      else {
        if (images.length >= 8) throw new Error('扫描件请按 8 页以内分批发送');
        const { createCanvas } = await import('@napi-rs/canvas');
        const size = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: 1500 / Math.max(size.width, size.height) });
        const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        await page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport }).promise;
        images.push({ type: 'image/jpeg', data: canvas.toBuffer('image/jpeg', 86).toString('base64') });
        pages.push('第 ' + i + ' 页见附图 ' + images.length);
      }
      page.cleanup();
    }
    return pages.join('\n\n');
  } finally {
    await task.destroy();
  }
}

export async function documentText(name, bytes, images) {
  const ext = name.split('.').pop().toLowerCase();
  if (ext === 'pdf') return pdf(bytes, images);
  if (['docx','xlsx','pptx'].includes(ext)) return office(bytes, ext);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (text.includes('\0')) throw new Error('请使用文本、PDF 或 Office 文档');
  return text;
}
