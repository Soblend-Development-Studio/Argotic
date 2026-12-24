import { createHash } from 'node:crypto'
import { userOf, deviceOf } from '../binary/jid.ts'
import { uint24, uint32 } from '../bytes.ts'
import { ArgoticError } from '../errors.ts'
import { ClientPayload, DeviceProps, encode, type proto } from '../proto/index.ts'
import { WHATSAPP_ORIGIN } from '../transport/connection.ts'
import type { DialOptions } from '../transport/dial.ts'
import { HttpClient, bodyOf } from '../transport/http.ts'
import type { Account, Credentials } from './credentials.ts'

/** Version of WhatsApp Web that the client declares. */
export type Version = readonly [number, number, number]

export const DEFAULT_VERSION: Version = [2, 3000, 1060507196]

/** Browsers that the phone knows how to show in its list of linked devices. */
export type Browser = 'chrome' | 'edge' | 'firefox' | 'opera' | 'safari'

export interface DeviceDescription {
  version: Version
  /** What the phone shows in its list of linked devices. */
  name: string
  browser: Browser
  /** Ask the phone for the whole history instead of the recent one. */
  fullHistory: boolean
}

// Values of the DeviceProps.PlatformType enumeration and of the last field of the QR code.
const BROWSERS: Record<Browser, { platform: number; clientType: string; label: string }> = {
  chrome: { platform: 1, clientType: '1', label: 'Chrome' },
  firefox: { platform: 2, clientType: '3', label: 'Firefox' },
  opera: { platform: 4, clientType: '5', label: 'Opera' },
  safari: { platform: 5, clientType: '6', label: 'Safari' },
  edge: { platform: 6, clientType: '2', label: 'Edge' }
}

const PLATFORM_WEB = 14
const RELEASE_CHANNEL = 0
const WEB_BROWSER = 0
const CONNECT_WIFI = 1
const CONNECT_USER_ACTIVATED = 1
const KEY_TYPE = Buffer.from([5])

/** Anything that does not look like a page load gets a page without the version. */
const PAGE_LOAD = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
  accept: 'text/html'
}

export function browserLabel(browser: Browser): string {
  return BROWSERS[browser].label
}

export function browserClientType(browser: Browser): string {
  return BROWSERS[browser].clientType
}

/** Payload of a device that already belongs to an account. */
export function loginPayload(account: Account, device: DeviceDescription): Buffer {
  return encode(ClientPayload, {
    ...basePayload(device),
    username: Number(userOf(account.jid)),
    device: deviceOf(account.jid),
    passive: true,
    pull: true,
    lidDbMigrated: true,
    lc: 1
  })
}

/** Payload of a device that wants to be paired. */
export function registrationPayload(credentials: Credentials, device: DeviceDescription): Buffer {
  const { identity, signedPreKey } = credentials
  return encode(ClientPayload, {
    ...basePayload(device),
    passive: false,
    pull: false,
    devicePairingData: {
      eRegid: uint32(identity.registrationId),
      eKeytype: KEY_TYPE,
      eIdent: identity.key.publicKey,
      eSkeyId: uint24(signedPreKey.id),
      eSkeyVal: signedPreKey.pair.publicKey,
      eSkeySig: signedPreKey.signature,
      buildHash: createHash('md5').update(device.version.join('.')).digest(),
      deviceProps: encode(DeviceProps, deviceProps(device))
    }
  })
}

function basePayload({ version }: DeviceDescription): proto.ClientPayload {
  const [primary, secondary, tertiary] = version
  return {
    userAgent: {
      platform: PLATFORM_WEB,
      releaseChannel: RELEASE_CHANNEL,
      appVersion: { primary, secondary, tertiary },
      mcc: '000',
      mnc: '000',
      osVersion: '0.1',
      manufacturer: '',
      device: 'Desktop',
      osBuildNumber: '0.1',
      localeLanguageIso6391: 'en',
      localeCountryIso31661Alpha2: 'US'
    },
    webInfo: { webSubPlatform: WEB_BROWSER },
    connectType: CONNECT_WIFI,
    connectReason: CONNECT_USER_ACTIVATED
  }
}

function deviceProps({ name, browser, fullHistory }: DeviceDescription): proto.DeviceProps {
  return {
    os: name,
    version: { primary: 10, secondary: 15, tertiary: 7 },
    platformType: BROWSERS[browser].platform,
    requireFullSync: fullHistory,
    historySyncConfig: {
      storageQuotaMb: 10_240,
      inlineInitialPayloadInE2EeMsg: true,
      supportCallLogHistory: false,
      supportBotUserAgentChatHistory: true,
      supportCagReactionsAndPolls: true,
      supportBizHostedMsg: true,
      supportRecentSyncChunkMessageCountTuning: true,
      supportHostedGroupMsg: true,
      supportFbidBotChatHistory: true,
      supportMessageAssociation: true,
      supportGroupHistory: false
    }
  }
}

/**
 * Reads the version that WhatsApp Web is serving right now. The server turns away clients that are
 * too old, and this lets an installed library outlive the version it was released with.
 */
export async function fetchLatestVersion(dialing: DialOptions = {}): Promise<Version> {
  const http = new HttpClient(dialing)
  try {
    const answer = await http.get(new URL(WHATSAPP_ORIGIN), { headers: PAGE_LOAD })
    let page = ''
    // It comes near the beginning of a page of more than a megabyte.
    for await (const piece of bodyOf(answer)) {
      page += piece.toString('latin1')
      const revision = /"client_revision":(\d+),/.exec(page)?.[1]
      if (revision) return [2, 3000, Number(revision)]
    }
    throw new ArgoticError('CONNECTION_FAILED', 'WhatsApp Web did not say which version it serves')
  } finally {
    http.close()
  }
}
