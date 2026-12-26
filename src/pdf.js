'use strict';

const zlib = require('node:zlib');

/**
 * PDF fayldagi betlar sonini avtomatik aniqlash (tashqi paketlarsiz).
 * Oddiy PDF, /Pages /Count daraxti va siqilgan /ObjStm oqimlarini qo'llab-quvvatlaydi.
 */
function countPdfPages(buffer) {
  if (!buffer || buffer.length < 10) return null;
  const text = buffer.toString('latin1');

  // 1-usul: Siqilmagan /Type /Page obyektlarini sanash (/Pages emas!)
  const pageMatches = text.match(/\/Type\s*\/Page(?![sA-Za-z0-9])/g);
  const directPageCount = pageMatches ? pageMatches.length : 0;

  // 2-usul: /Type /Pages ichidagi eng katta /Count qiymati (root Pages node)
  let maxTreeCount = 0;
  const pagesBlocks = text.match(/<<(?:(?!>>).)*?\/Type\s*\/Pages(?![A-Za-z0-9])(?:(?!>>).)*?>>/gs) || [];
  for (const block of pagesBlocks) {
    const cm = block.match(/\/Count\s+(\d{1,6})/);
    if (cm) {
      const n = parseInt(cm[1], 10);
      if (n > maxTreeCount && n <= 20000) maxTreeCount = n;
    }
  }

  if (maxTreeCount > 0) {
    return Math.max(maxTreeCount, directPageCount);
  }
  if (directPageCount > 0) {
    return directPageCount;
  }

  // 3-usul: FlateDecode bilan siqilgan object stream (/ObjStm) larni tekshirish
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
    } catch {
      // Bu streamni o'tkazib yuborish
    }
  }

  if (compressedMaxTree > 0) return Math.max(compressedMaxTree, compressedCount);
  if (compressedCount > 0) return compressedCount;

  return null;
}

module.exports = { countPdfPages };
