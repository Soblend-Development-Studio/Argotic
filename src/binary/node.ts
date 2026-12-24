export type Attributes = Record<string, string | undefined>
export type NodeContent = readonly BinaryNode[] | Uint8Array | string | undefined

/** A stanza, or one of its children. */
export interface BinaryNode {
  readonly tag: string
  readonly attrs: Attributes
  readonly content: NodeContent
}

const NO_CHILDREN: readonly BinaryNode[] = []

/** Builds a node. Attributes set to undefined are left out when it is encoded. */
export function node(tag: string, attrs: Attributes = {}, content?: NodeContent): BinaryNode {
  return { tag, attrs, content }
}

export function childrenOf(parent: BinaryNode | undefined): readonly BinaryNode[] {
  return parent !== undefined && Array.isArray(parent.content)
    ? (parent.content as readonly BinaryNode[])
    : NO_CHILDREN
}

export function findChild(parent: BinaryNode | undefined, tag: string): BinaryNode | undefined {
  for (const child of childrenOf(parent)) {
    if (child.tag === tag) return child
  }
  return undefined
}

export function filterChildren(parent: BinaryNode | undefined, tag: string): BinaryNode[] {
  return childrenOf(parent).filter(child => child.tag === tag)
}

export function bytesOf(target: BinaryNode | undefined): Buffer | undefined {
  const content = target?.content
  if (content instanceof Uint8Array) return content as Buffer
  return typeof content === 'string' ? Buffer.from(content) : undefined
}

export function textOf(target: BinaryNode | undefined): string | undefined {
  const content = target?.content
  if (typeof content === 'string') return content
  return content instanceof Uint8Array ? Buffer.from(content).toString() : undefined
}

/** Renders a node as XML for logs. Binary content is reduced to its size. */
export function describeNode(target: BinaryNode, indent = ''): string {
  const attributes = Object.entries(target.attrs)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ` ${key}="${value}"`)
    .join('')
  const { content } = target
  if (content === undefined) return `${indent}<${target.tag}${attributes}/>`
  let body: string
  if (typeof content === 'string') body = content
  else if (content instanceof Uint8Array) body = `[${content.length} bytes]`
  else {
    const children = content.map(child => describeNode(child, `${indent}  `)).join('\n')
    body = `\n${children}\n${indent}`
  }
  return `${indent}<${target.tag}${attributes}>${body}</${target.tag}>`
}
