/** What a converter can read. A path is better for large files, which then are not in memory. */
export type ConvertibleFile = Uint8Array | { path: string }

export interface StickerLook {
  /** How an image that is not square fills the sticker. By default, `contain`, which shows it all. */
  fit?: 'contain' | 'cover'
  shape?: 'circle' | 'rounded' | 'square'
}

/** Changes files to what WhatsApp expects. `argotic/converter` has one. */
export interface Converter {
  /** WebP of 512 by 512 pixels, with movement if the file has it. */
  sticker(file: ConvertibleFile, look: StickerLook): Promise<Uint8Array>
  /** JPEG of about 100 pixels. Undefined if it cannot be known how the file looks. */
  thumbnail(file: ConvertibleFile, kind: 'image' | 'video'): Promise<Uint8Array | undefined>
  /** Ogg with Opus, the only format of the voice messages. Undefined if it cannot convert audio. */
  voice(file: ConvertibleFile): Promise<Uint8Array | undefined>
}
