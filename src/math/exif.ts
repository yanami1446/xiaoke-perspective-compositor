/**
 * Zero-dependency browser EXIF focal length reader for JPEG photos
 * (Android phones, mirrorless/DSLR cameras).
 * Extracts FocalLengthIn35mmFilm (0xA405) or falls back to FocalLength (0x920A) when possible.
 */
export async function readExifFocalLength35mm(file: File): Promise<number | null> {
  if (!file.type.includes('jpeg') && !file.name.toLowerCase().endsWith('.jpg') && !file.name.toLowerCase().endsWith('.jpeg')) {
    return null;
  }
  try {
    // Only need the first 128 KB for EXIF APP1 header
    const slice = file.slice(0, 131072);
    const buf = await slice.arrayBuffer();
    const view = new DataView(buf);
    if (view.byteLength < 12 || view.getUint16(0, false) !== 0xffd8) {
      return null;
    }

    let offset = 2;
    while (offset + 4 < view.byteLength) {
      const marker = view.getUint16(offset, false);
      offset += 2;
      if (marker === 0xffe1) {
        // APP1 segment
        const length = view.getUint16(offset, false);
        if (offset + 8 > view.byteLength) return null;
        // Check "Exif\0\0"
        if (
          view.getUint8(offset + 2) === 0x45 &&
          view.getUint8(offset + 3) === 0x78 &&
          view.getUint8(offset + 4) === 0x69 &&
          view.getUint8(offset + 5) === 0x66 &&
          view.getUint8(offset + 6) === 0x00 &&
          view.getUint8(offset + 7) === 0x00
        ) {
          const tiffStart = offset + 8;
          return parseTiffForFocal35mm(view, tiffStart);
        }
        offset += length;
      } else if ((marker & 0xff00) !== 0xff00) {
        break;
      } else if (marker === 0xffda || marker === 0xffd9) {
        break;
      } else {
        const size = view.getUint16(offset, false);
        offset += size;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function parseTiffForFocal35mm(view: DataView, tiffStart: number): number | null {
  if (tiffStart + 8 > view.byteLength) return null;
  const byteOrder = view.getUint16(tiffStart, false);
  const little = byteOrder === 0x4949; // 'II'
  if (!little && byteOrder !== 0x4d4d) return null;

  const firstIfdOffset = view.getUint32(tiffStart + 4, little);
  const ifd0 = tiffStart + firstIfdOffset;
  if (ifd0 + 2 > view.byteLength) return null;

  const entries = view.getUint16(ifd0, little);
  let exifIfdPointer: number | null = null;

  for (let i = 0; i < entries; i++) {
    const entryOffset = ifd0 + 2 + i * 12;
    if (entryOffset + 12 > view.byteLength) break;
    const tag = view.getUint16(entryOffset, little);
    if (tag === 0x8769) {
      exifIfdPointer = view.getUint32(entryOffset + 8, little);
      break;
    }
  }

  if (exifIfdPointer === null) return null;
  const exifIfd = tiffStart + exifIfdPointer;
  if (exifIfd + 2 > view.byteLength) return null;

  const exifEntries = view.getUint16(exifIfd, little);
  let focal35: number | null = null;

  for (let i = 0; i < exifEntries; i++) {
    const entryOffset = exifIfd + 2 + i * 12;
    if (entryOffset + 12 > view.byteLength) break;
    const tag = view.getUint16(entryOffset, little);
    if (tag === 0xa405) {
      // FocalLengthIn35mmFilm (SHORT)
      const val = view.getUint16(entryOffset + 8, little);
      if (val >= 8 && val <= 400) {
        focal35 = val;
        break;
      }
    }
  }

  return focal35;
}
