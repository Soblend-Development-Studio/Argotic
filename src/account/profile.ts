import type { AppState } from '../app-state/app-state.ts'
import { toJid, toUserJid } from '../binary/jid.ts'
import { findChild, node } from '../binary/node.ts'
import { ArgoticError, QueryError } from '../errors.ts'
import type { Link } from '../messages/link.ts'
import { isOwn } from '../messages/origin.ts'
import type { TrustTokens } from '../messages/trust-tokens.ts'
import { askMex } from '../session/mex.ts'
import type { Presence } from './presence.ts'
import { saveSettings } from './settings.ts'

/** Number that WhatsApp Web 2.3000.1055156383 gives to the query that changes the description. */
export const UPDATE_ABOUT = '9152604461510864'
/** Seconds that a description lasts when it has no end. */
const FOREVER = -1

const NOT_ALLOWED = 401
const NOT_SET = 404

export interface Picture {
  id: string
  url: string
}

export interface ProfileParts {
  tokens: TrustTokens
  state: AppState
  presence: Presence
}

/** What this account shows about itself, and the pictures of others. */
export class Profile {
  private readonly link: Link
  private readonly parts: ProfileParts

  /** @internal */
  constructor(link: Link, parts: ProfileParts) {
    this.link = link
    this.parts = parts
  }

  /** The name that people who do not have this account as a contact see. */
  async setName(name: string): Promise<void> {
    const { presence, state } = this.parts
    await saveSettings(state, [{ name: 'setting_pushName', value: { pushNameSetting: { name } } }])
    this.link.rename(name)
    presence.announce()
  }

  /** The text that contacts see under the name. An empty one deletes it. */
  async setAbout(text: string): Promise<void> {
    const input = {
      text: text === '' ? null : text,
      ephemeral_duration_sec: text === '' ? 0 : FOREVER
    }
    const data = (await askMex(this.link.ask, UPDATE_ABOUT, { input })) as {
      xwa2_update_text_status?: { result?: string }
    }
    const { result } = data.xwa2_update_text_status ?? {}
    if (result !== 'SUCCESS') {
      throw new ArgoticError('QUERY_FAILED', `WhatsApp did not accept the description: ${result}`)
    }
  }

  /**
   * The picture of a person or a group. Undefined if there is none, or if whoever it is does not
   * show it to this account.
   */
  async picture(
    chat: string,
    { preview = false }: { preview?: boolean } = {}
  ): Promise<Picture | undefined> {
    const { account, addresses, ask } = this.link
    const { tokens } = this.parts
    const target = toUserJid(toJid(chat))
    await addresses.load([target])
    await tokens.loadPerson(target)
    // The server does not answer if this account proves to itself that it is not a stranger.
    const token = isOwn(target, account) ? undefined : tokens.tokenOf(target)
    const attributes = { type: preview ? 'preview' : 'image', query: 'url' }
    const proof = token && [node('tctoken', {}, token)]
    try {
      const response = await ask({
        xmlns: 'w:profile:picture',
        type: 'get',
        target,
        content: [node('picture', attributes, proof)]
      })
      const { id, url } = findChild(response, 'picture')?.attrs ?? {}
      return id && url ? { id, url } : undefined
    } catch (error) {
      const isMissing = error instanceof QueryError && [NOT_ALLOWED, NOT_SET].includes(error.status)
      if (isMissing) return undefined
      throw error
    }
  }

  /** Changes the picture of this account, or of a group. It has to be a square JPEG image. */
  setPicture(jpeg: Uint8Array, group?: string): Promise<void> {
    return this.changePicture(group, jpeg)
  }

  removePicture(group?: string): Promise<void> {
    return this.changePicture(group, undefined)
  }

  private async changePicture(
    group: string | undefined,
    jpeg: Uint8Array | undefined
  ): Promise<void> {
    await this.link.ask({
      xmlns: 'w:profile:picture',
      type: 'set',
      target: group === undefined ? undefined : toJid(group),
      content: jpeg && [node('picture', { type: 'image' }, jpeg)]
    })
  }
}
