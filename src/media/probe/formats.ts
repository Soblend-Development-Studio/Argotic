import { parseMp3, parseOgg, parseWav } from './audio.ts'
import { parseGif, parseJpeg, parsePng, parseWebp } from './image.ts'
import { parseMp4 } from './mp4.ts'
import type { Parser } from './parser.ts'

export interface Format {
  mimeType: string
  parse?: () => Parser
}

/** Recognises a file by how it begins. */
export function formatOf(head: Buffer): Format | undefined {
  const text = head.toString('latin1')
  if (text.startsWith('\xff\xd8\xff')) return { mimeType: 'image/jpeg', parse: parseJpeg }
  if (text.startsWith('\x89PNG\r\n\x1a\n')) return { mimeType: 'image/png', parse: parsePng }
  if (text.startsWith('GIF8')) return { mimeType: 'image/gif', parse: parseGif }
  if (text.startsWith('RIFF')) return riffFormat(text.slice(8, 12))
  if (text.startsWith('OggS')) {
    const mimeType = text.includes('OpusHead') ? 'audio/ogg; codecs=opus' : 'audio/ogg'
    return { mimeType, parse: parseOgg }
  }
  if (text.slice(4, 8) === 'ftyp') return isoFormat(text.slice(8, 12))
  if (text.startsWith('ID3') || isMp3Frame(head)) return { mimeType: 'audio/mpeg', parse: parseMp3 }
  if (isAacFrame(head)) return { mimeType: 'audio/aac' }
  if (text.startsWith('#!AMR')) return { mimeType: 'audio/amr' }
  if (text.startsWith('fLaC')) return { mimeType: 'audio/flac' }
  if (text.startsWith('\x1aE\xdf\xa3')) return { mimeType: 'video/webm' }
  if (text.startsWith('%PDF-')) return { mimeType: 'application/pdf' }
  return undefined
}

function riffFormat(type: string): Format | undefined {
  if (type === 'WEBP') return { mimeType: 'image/webp', parse: parseWebp }
  return type === 'WAVE' ? { mimeType: 'audio/wav', parse: parseWav } : undefined
}

function isoFormat(brand: string): Format {
  if (brand === 'M4A ' || brand === 'M4B ') return { mimeType: 'audio/mp4', parse: parseMp4 }
  if (brand === 'qt  ') return { mimeType: 'video/quicktime', parse: parseMp4 }
  if (brand.startsWith('3g')) return { mimeType: 'video/3gpp', parse: parseMp4 }
  if (/^(heic|heix|mif1)$/.test(brand)) return { mimeType: 'image/heic' }
  if (brand === 'avif') return { mimeType: 'image/avif' }
  return { mimeType: 'video/mp4', parse: parseMp4 }
}

/** The first eleven bits of a frame are ones, and then comes the layer, which is 3 in an MP3. */
function isMp3Frame(head: Buffer): boolean {
  return head[0] === 0xff && head[1] >= 0xe0 && ((head[1] >> 1) & 3) === 1
}

function isAacFrame(head: Buffer): boolean {
  return head[0] === 0xff && (head[1] & 0xf6) === 0xf0
}
