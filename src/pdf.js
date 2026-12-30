'use strict';

const zlib = require('node:zlib');

/**
 * PDF fayldagi betlar sonini avtomatik aniqlash (tashqi paketlarsiz).
 */
function countPdfPages(buffer) {
  if (!buffer || buffer.length < 10) return null;
  const text = buffer.toString('latin1');

  const pageMatches = text.match(/\/Type\s*\/Page(?![sA-Za-z0-9])/g);
  const directPageCount = pageMatches ? pageMatches.length : 0;

  let maxTreeCount = 0;
  const pagesBlocks = text.match(/<<(?:(?!>>).)*?\/Type\s*\/Pages(?![A-Za-z0-9])(?:(?!>>).)*?>>/gs) || [];
  for (const block of pagesBlocks) {
    const cm = block.match(/\/Count\s+(\d{1,6})/);
    if (cm) {
      const n = parseInt(cm[1], 10);
      if (n > maxTreeCount && n <= 20000) maxTreeCount = n;
    }
  }

  if (maxTreeCount > 0) return Math.max(maxTreeCount, directPageCount);
  if (directPageCount > 0) return directPageCount;

  let compressedCount = 0;
  let compressedMaxTree = 0;
  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;
  let scanned = 0;
  while ((m = streamRegex.exec(text)) !== null && scanned < 40) {
    const headerSlice = text.slice(Math.max(0, m.index - 240), m.index);
    if (!/\/FlateDecode/.test(headerSlice) || (!/\/ObjStm/.test(headerSlice) && !/\/Pages/.test(headerSlice))) {
      continue;
    }
    scanned += 1;
    try {
      const rawBytes = Buffer.from(m[1], 'latin1');
      const inflated = zlib.inflateSync(rawBytes).toString('latin1');
      const pm = inflated.match(/\/Type\s*\/Page(?![sA-Za-z0-9])/g);
      if (pm) compressedCount += pm.length;
      const cmAll = inflated.matchAll(/\/Type\s*\/Pages(?![A-Za-z0-9])[\s\S]{0,120}?\/Count\s+(\d{1,6})/g);
      for (const cm of cmAll) {
        const n = parseInt(cm[1], 10);
        if (n > compressedMaxTree && n <= 20000) compressedMaxTree = n;
      }
    } catch {}
  }

  if (compressedMaxTree > 0) return Math.max(compressedMaxTree, compressedCount);
  if (compressedCount > 0) return compressedCount;
  return null;
}

/**
 * DOCX / PPTX (Office Open XML ZIP) ichidan docProps/app.xml orqali bet/slayd sonini aniqlash.
 */
function countOfficePages(buffer) {
  if (!buffer || buffer.length < 30 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) return null;
  try {
    let offset = 0;
    while (offset + 30 < buffer.length) {
      if (buffer.readUInt32LE(offset) !== 0x04034b50) break;
      const method = buffer.readUInt16LE(offset + 8);
      const compSize = buffer.readUInt32LE(offset + 18);
      const nameLen = buffer.readUInt16LE(offset + 26);
      const extraLen = buffer.readUInt16LE(offset + 28);
      const nameStart = offset + 30;
      const name = buffer.subarray(nameStart, nameStart + nameLen).toString('utf8');
      const dataStart = nameStart + nameLen + extraLen;
      const dataEnd = dataStart + compSize;
      if (compSize > 0 && dataEnd <= buffer.length && name === 'docProps/app.xml') {
        const slice = buffer.subarray(dataStart, dataEnd);
        const xml = method === 8 ? zlib.inflateRawSync(slice).toString('utf8') : slice.toString('utf8');
        const m = xml.match(/<(?:Pages|Slides)>(\d{1,5})<\/(?:Pages|Slides)>/i);
        if (m) return Math.max(1, parseInt(m[1], 10));
        return null;
      }
      if (compSize === 0) break;
      offset = dataEnd;
    }
  } catch {}
  return null;
}

module.exports = { countPdfPages, countOfficePages };
