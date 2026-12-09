/* What an image actually is, whatever it was labelled.

   GHL records a content type at upload and it is routinely wrong — a PNG
   stored as image/jpeg is common. Claude checks the declared type against
   the bytes and refuses the WHOLE request when they disagree:

     "the image was specified using the image/jpeg media type,
      but the image appears to be a image/png image"

   One mislabelled photo emptied an entire intake extraction. So the label
   is ignored and the file signature is read instead.

   Kept dependency-free and apart from ghl-conversations so it can be tested
   without dragging the GHL client in. */

/** The only four types the vision API accepts. */
export const SUPPORTED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const

/** The real media type, read from the file signature. Null if it is not one
 *  of the four — skipped rather than guessed at. */
export function sniffImageType(buf: Buffer): string | null {
  if (buf.length < 12) return null
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return 'image/png'
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif'
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return null
}
