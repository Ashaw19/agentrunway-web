/**
 * Turns a receipt photo upright before OCR. Server only.
 *
 * An iPhone saves a portrait photo as landscape pixels plus an EXIF flag that
 * says "rotate 90°". Viewers apply the flag; a vision model may not, and then
 * reads the receipt sideways, where a slashed zero is easily taken for an 8.
 * Photos from the web upload are already upright (the browser applies the flag
 * when it compresses them), so only flagged images are re-encoded.
 */
import sharp from "sharp";

/**
 * JPEG, PNG or WebP by the file's own first bytes, not the type the upload
 * claims. These are the formats a receipt photo comes in with a rotation flag.
 * Anything else (SVG, TIFF, GIF, HEIC) never reaches the image library, whose
 * decoders for those formats have had remote code execution flaws
 * (GHSA-wq5f-xc86-pv6w, GHSA-rgj7-g3m4-5g8c, GHSA-f88m-g3jw-g9cj).
 */
function isPhoto(bytes: Buffer): boolean {
  const ascii = (from: number, to: number) => bytes.toString("latin1", from, to);
  return (
    (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
    ascii(0, 8) === "\x89PNG\r\n\x1a\n" ||
    (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP")
  );
}

export async function uprightImage(
  bytes: Buffer,
  mimeType: string,
): Promise<{ bytes: Buffer; mimeType: string }> {
  if (!isPhoto(bytes)) return { bytes, mimeType };
  try {
    const { orientation } = await sharp(bytes).metadata();
    if (!orientation || orientation === 1) return { bytes, mimeType };
    const upright = await sharp(bytes).rotate().jpeg({ quality: 92 }).toBuffer();
    return { bytes: upright, mimeType: "image/jpeg" };
  } catch (err) {
    // A damaged photo goes to OCR as it came.
    console.warn("[receipt/extract] Couldn't turn the image upright:", err instanceof Error ? err.message : err);
    return { bytes, mimeType };
  }
}
