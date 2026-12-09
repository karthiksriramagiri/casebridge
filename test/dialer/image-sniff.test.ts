import test from 'node:test'
import assert from 'node:assert/strict'
import { sniffImageType } from '../../app/dialer/_lib/image-type.ts'

/* GHL records a content type at upload and it is routinely wrong. Claude
   checks the declared type against the bytes and refuses the WHOLE request
   when they disagree, so one mislabelled photo emptied an entire intake:

     "the image was specified using the image/jpeg media type,
      but the image appears to be a image/png image"

   The label is ignored now and the signature is read instead. */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0, 0])
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(10)])
const GIF = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(10)])
const WEBP = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('WEBP', 'ascii'), Buffer.alloc(4)])
const PDF = Buffer.concat([Buffer.from('%PDF-1.7', 'ascii'), Buffer.alloc(10)])

test('a PNG that GHL called a JPEG reads as a PNG', () => {
  assert.equal(sniffImageType(PNG), 'image/png')
})

test('every type the API accepts is recognised', () => {
  assert.equal(sniffImageType(JPEG), 'image/jpeg')
  assert.equal(sniffImageType(PNG), 'image/png')
  assert.equal(sniffImageType(GIF), 'image/gif')
  assert.equal(sniffImageType(WEBP), 'image/webp')
})

test('something that is not an image at all is skipped, not guessed', () => {
  assert.equal(sniffImageType(PDF), null)
})

test('a truncated file is skipped rather than sent half-read', () => {
  assert.equal(sniffImageType(Buffer.from([0x89, 0x50])), null)
  assert.equal(sniffImageType(Buffer.alloc(0)), null)
})

test('a jpeg variant still reads as a jpeg', () => {
  assert.equal(sniffImageType(Buffer.concat([Buffer.from([0xff,0xd8,0xff,0xdb]), Buffer.alloc(10)])), 'image/jpeg')
})
