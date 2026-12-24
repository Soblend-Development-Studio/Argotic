import { GROUP_SERVER_JID } from '../binary/jid.ts'
import { filterChildren, findChild, node } from '../binary/node.ts'
import { ArgoticError } from '../errors.ts'
import type { Link } from '../messages/link.ts'
import { personOf, type Person } from '../messages/person.ts'
import { askGroups, type GroupDirectory } from './directory.ts'
import {
  learnParticipants,
  participantsOf,
  readGroup,
  readLinkedGroup,
  type GroupInfo,
  type LinkedGroup
} from './group.ts'
import { changeNodes } from './groups.ts'

export interface NewCommunityOptions {
  description?: string
  /** An administrator has to accept whoever wants to join. */
  approveMembers?: boolean
}

/** Groups of groups. Their members, details and invitations are managed like those of any group. */
export class Communities {
  private readonly link: Link
  private readonly directory: GroupDirectory

  /** @internal */
  constructor(link: Link, directory: GroupDirectory) {
    this.link = link
    this.directory = directory
  }

  /** WhatsApp also creates the group of announcements. To add others, use `groups.create`. */
  async create(subject: string, options: NewCommunityOptions = {}): Promise<GroupInfo> {
    const { description, approveMembers = true } = options
    const mode = approveMembers ? 'request_required' : undefined
    const request = node('create', { subject }, [
      node('parent', { default_membership_approval_mode: mode }),
      ...changeNodes({ description })
    ])
    const answer = await askGroups(this.link, 'set', GROUP_SERVER_JID, request)
    const created = findChild(answer, 'group')
    if (!created) throw new ArgoticError('QUERY_FAILED', 'WhatsApp did not describe the community')
    const community = await readGroup(created, this.link.addresses)
    return { ...community, description: description || undefined }
  }

  async groups(community: string): Promise<LinkedGroup[]> {
    const answer = await askGroups(this.link, 'get', community, node('sub_groups'))
    return filterChildren(findChild(answer, 'sub_groups'), 'group').map(readLinkedGroup)
  }

  /** This account has to be an administrator of the groups too. */
  async addGroups(community: string, groups: readonly string[]): Promise<void> {
    const content = groups.map(jid => node('group', { jid }))
    const request = node('links', {}, [node('link', { link_type: 'sub_group' }, content)])
    await askGroups(this.link, 'set', community, request)
  }

  async removeGroups(community: string, groups: readonly string[]): Promise<void> {
    const content = groups.map(jid => node('group', { jid }))
    await askGroups(
      this.link,
      'set',
      community,
      node('unlink', { unlink_type: 'sub_group' }, content)
    )
  }

  /** People in any of the groups of the community. */
  async members(community: string): Promise<Person[]> {
    const { addresses } = this.link
    const request = node('linked_groups_participants')
    const answer = await askGroups(this.link, 'get', community, request)
    const people = findChild(answer, 'linked_groups_participants')
    await learnParticipants(people, addresses)
    return participantsOf(people).map(jid => personOf(addresses, jid))
  }

  /** Its groups stop being together, but they are not deleted. */
  async deactivate(community: string): Promise<void> {
    await askGroups(this.link, 'set', community, node('delete_parent'))
    this.directory.forget(community)
  }
}
