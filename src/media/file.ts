import { asBuffer } from '../bytes.ts'
import type { Int64 } from '../proto/index.ts'

const EMPTY = Buffer.alloc(0)

export type MediaKind = 'audio' | 'document' | 'image' | 'sticker' | 'video'

/** What is needed to download something, whatever it contains. */
export interface RemoteFile {
  kind: MediaKind | 'app-state' | 'history'
  /** Bytes once decrypted. */
  size: number
  directPath: string
  /** Empty if the file is not encrypted, as happens in channels. */
  key: Buffer
  sha256: Buffer
  encryptedSha256: Buffer
}

/** Everything needed to download and decrypt a file. It can be stored to do it later. */
export interface MediaFile extends RemoteFile {
  kind: MediaKind
  mimeType: string
}

/** What can be learned by reading a file. */
export interface MediaDetails {
  width?: number
  height?: number
  seconds?: number
  animated?: boolean
  /** 64 volumes from 0 to 100. */
  waveform?: Buffer
}

/** A file in the servers of WhatsApp. It can be sent many times without uploading it again. */
export interface UploadedFile extends MediaFile, MediaDetails {
  name?: string
  url?: string
  /** Proves each part of a video or an audio, so that it can be played before it is complete. */
  sidecar?: Buffer
  /** Only in files for channels, which refer to them with it. */
  handle?: string
  uploadedAt: Date
}

/** How the protocol says where a file is. */
export interface FileReference {
  directPath?: string
  fileEncSha256?: Uint8Array
  fileLength?: Int64
  fileSha256?: Uint8Array
  mediaKey?: Uint8Array
}

export function remoteFile<Kind extends RemoteFile['kind']>(
  kind: Kind,
  reference: FileReference
): RemoteFile & { kind: Kind } {
  const { directPath = '', fileLength, mediaKey, fileSha256, fileEncSha256 } = reference
  return {
    kind,
    size: Number(fileLength ?? 0),
    directPath,
    key: asBuffer(mediaKey ?? EMPTY),
    sha256: asBuffer(fileSha256 ?? EMPTY),
    encryptedSha256: asBuffer(fileEncSha256 ?? EMPTY)
  }
}

export function isEncrypted({ key }: RemoteFile): boolean {
  return key.length > 0
}

/** Files can be stored as JSON, which turns their buffers into something else. */
export function reviveFile<File extends RemoteFile>(file: File): File {
  const { key, sha256, encryptedSha256 } = file
  return {
    ...file,
    key: Buffer.from(key),
    sha256: Buffer.from(sha256),
    encryptedSha256: Buffer.from(encryptedSha256)
  }
}
