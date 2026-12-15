/** How small to make a photo: longest side, and a size it must fit under. */
export interface CompressTarget {
  maxSide: number;
  maxBytes: number;
}
/** A parcel photo only has to show the box: ~1000 px, under 70 KB. */
export const PARCEL_PHOTO: CompressTarget = { maxSide: 1024, maxBytes: 70 * 1024 };
/** An invoice / challan photo must stay readable: ~1400 px, under 140 KB. */
export const PAPER_PHOTO: CompressTarget = { maxSide: 1400, maxBytes: 140 * 1024 };

const QUALITIES = [0.62, 0.5, 0.4, 0.3];

function encode(canvas: HTMLCanvasElement, type: string, quality: number) {
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not process the photo'))), type, quality)
  );
}

/**
 * Shrinks a phone photo before it's sent, so it uploads fast on a weak connection and
 * the database stays small: a 4-8 MB camera shot ends up around 40-140 KB. WebP where the
 * phone can make it (smaller for the same quality), else JPEG; the quality steps down
 * and then the picture gets smaller until it fits under `maxBytes`.
 */
export async function compressImage(file: Blob, target: CompressTarget = PARCEL_PHOTO): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('That file isn’t a picture this phone can read'));
      i.src = url;
    });
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not process the photo');

    let side = target.maxSide;
    let best: Blob | null = null;
    for (let round = 0; round < 3; round++, side = Math.round(side * 0.75)) {
      const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      for (const q of QUALITIES) {
        let blob = await encode(canvas, 'image/webp', q);
        // Phones that can't make WebP hand back a PNG - use JPEG there.
        if (blob.type !== 'image/webp') blob = await encode(canvas, 'image/jpeg', q);
        if (!best || blob.size < best.size) best = blob;
        if (blob.size <= target.maxBytes) return blob;
      }
      if (scale === 1 && round > 0) break; // already at the photo's own size
    }
    return best!;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export const blobToDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });

/**
 * Turns a saved data: URL back into a file. Decoded by hand, not with fetch(): the
 * site's Content-Security-Policy (connect-src 'self') blocks fetch('data:...'), which
 * made every receipt submission fail with "Failed to fetch" in production.
 */
export async function dataUrlToBlob(dataUrl: string): Promise<Blob> {
  const comma = dataUrl.indexOf(',');
  if (!dataUrl.startsWith('data:') || comma < 0) throw new Error('Not a data URL');
  const meta = dataUrl.slice(5, comma); // e.g. "image/jpeg;base64"
  const type = meta.split(';')[0] || 'application/octet-stream';
  const body = dataUrl.slice(comma + 1);
  if (!/;base64$/i.test(meta)) return new Blob([decodeURIComponent(body)], { type });
  const bin = atob(body);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}
