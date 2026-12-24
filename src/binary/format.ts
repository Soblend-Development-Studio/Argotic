/** First byte of every value in the binary format. 1 to 235 are single-byte tokens. */
export const Tag = {
  ListEmpty: 0,
  Dictionary0: 236,
  Dictionary3: 239,
  InteropJid: 245,
  MessengerJid: 246,
  DeviceJid: 247,
  List8: 248,
  List16: 249,
  JidPair: 250,
  Hex8: 251,
  Binary8: 252,
  Binary20: 253,
  Binary32: 254,
  Nibble8: 255
} as const

/** Second byte of a DeviceJid: which server the user belongs to. */
export const Domain = {
  User: 0,
  Lid: 1,
  Hosted: 128,
  HostedLid: 129
} as const

/** Longest string that can be packed at four bits per character. */
export const MAX_PACKED_LENGTH = 127

export const COMPRESSED_FLAG = 2
