'use strict';

/**
 * Oddiy va xavfsiz multipart/form-data parser (tashqi paketlarsiz).
 * Hajm cheklovi va magic-bytes tekshiruvini o'z ichiga oladi.
 */
function parseMultipart(req, maxTotalBytes) {
  return new Promise((resolve, reject) => {
    const contentType = req.headers['content-type'] || '';
    const match = contentType.match(/boundary=(?:"([^"]+)"|([^\s;]+))/i);
    if (!match) {
      return reject(new Error('Multipart boundary topilmadi.'));
    }
    const boundary = '--' + (match[1] || match[2]);
    const chunks = [];
    let total = 0;

    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxTotalBytes) {
        reject(Object.assign(new Error('Fayl hajmi ruxsat etilgan chegaradan oshib ketdi.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', reject);
    req.on('end', () => {
      try {
        const buffer = Buffer.concat(chunks);
        const boundaryBuf = Buffer.from(boundary);
        const fields = {};
        const files = {};

        let pos = buffer.indexOf(boundaryBuf);
        if (pos === -1) return resolve({ fields, files });

        while (pos !== -1) {
          pos += boundaryBuf.length;
          // Yakuniy chegara "--"
          if (buffer[pos] === 0x2d && buffer[pos + 1] === 0x2d) break;
          // CRLF o'tkazib yuborish
          if (buffer[pos] === 0x0d && buffer[pos + 1] === 0x0a) pos += 2;

          const headerEnd = buffer.indexOf(Buffer.from('\r\n\r\n'), pos);
          if (headerEnd === -1) break;
          const headerText = buffer.subarray(pos, headerEnd).toString('utf8');
          const dataStart = headerEnd + 4;

          const nextBoundary = buffer.indexOf(boundaryBuf, dataStart);
          if (nextBoundary === -1) break;
          // Oxirgi \r\n ni olib tashlash
          let dataEnd = nextBoundary;
          if (buffer[dataEnd - 2] === 0x0d && buffer[dataEnd - 1] === 0x0a) dataEnd -= 2;

          const dispMatch = headerText.match(/Content-Disposition:\s*form-data;\s*([^\r\n]+)/i);
          if (dispMatch) {
            const nameMatch = dispMatch[1].match(/name="([^"]+)"/i);
            const fileMatch = dispMatch[1].match(/filename="([^"]*)"/i);
            const mimeMatch = headerText.match(/Content-Type:\s*([^\r\n;]+)/i);
            const name = nameMatch ? nameMatch[1] : '';

            if (fileMatch && fileMatch[1]) {
              const rawData = buffer.subarray(dataStart, dataEnd);
              files[name] = {
                originalName: fileMatch[1].replace(/[\\/]/g, '_').slice(0, 120),
                mime: mimeMatch ? mimeMatch[1].trim().toLowerCase() : 'application/octet-stream',
                buffer: rawData,
                size: rawData.length
              };
            } else if (name) {
              fields[name] = buffer.subarray(dataStart, dataEnd).toString('utf8');
            }
          }
          pos = nextBoundary;
        }
        resolve({ fields, files });
      } catch (err) {
        reject(err);
      }
    });
  });
}

function isPdfBuffer(buf) {
  if (!buf || buf.length < 5) return false;
  // Ba'zi PDF larda %PDF- boshidagi 1024 bayt ichida bo'ladi
  return buf.subarray(0, Math.min(buf.length, 1024)).includes(Buffer.from('%PDF-'));
}

function detectImageExt(buf) {
  if (!buf || buf.length < 12) return null;
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  // PNG
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return '.png';
  // WebP
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp';
  return null;
}

module.exports = {
  parseMultipart,
  isPdfBuffer,
  detectImageExt
};
