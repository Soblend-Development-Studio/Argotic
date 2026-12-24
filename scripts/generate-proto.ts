import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Turns the definitions in proto/ into two files:
 *
 * - src/proto/schema.ts: one line of text per message, compiled on first use by codec.ts
 * - src/proto/types.ts: the matching TypeScript types
 *
 * Only messages reachable from ROOTS are emitted.
 */
const ROOTS = [
  'ADVDeviceIdentity',
  'ADVKeyIndexList',
  'ADVSignedDeviceIdentity',
  'ADVSignedDeviceIdentityHMAC',
  'ADVSignedKeyIndexList',
  'CertChain',
  'CertChain.NoiseCertificate.Details',
  'ClientPayload',
  'DeviceProps',
  'ExternalBlobReference',
  'HandshakeMessage',
  'HistorySync',
  'LIDMigrationMappingSyncPayload',
  'MediaRetryNotification',
  'Message',
  'Message.EncReactionMessage',
  'Message.EventResponseMessage',
  'Message.PollVoteMessage',
  'Message.ReactionMessage',
  'ServerErrorReceipt',
  'SyncActionData',
  'SyncdMutations',
  'SyncdPatch',
  'SyncdSnapshot',
  'VerifiedNameCertificate',
  'VerifiedNameCertificate.Details'
]

const SCALARS: Record<string, { code: string; type: string }> = {
  string: { code: 's', type: 'string' },
  bytes: { code: 'b', type: 'Uint8Array' },
  bool: { code: 'B', type: 'boolean' },
  int32: { code: 'i', type: 'number' },
  uint32: { code: 'u', type: 'number' },
  int64: { code: 'I', type: 'Int64' },
  uint64: { code: 'U', type: 'Int64' },
  fixed32: { code: 'x', type: 'number' },
  sfixed32: { code: 'z', type: 'number' },
  fixed64: { code: 'X', type: 'Int64' },
  sfixed64: { code: 'Z', type: 'Int64' },
  float: { code: 'f', type: 'number' },
  double: { code: 'd', type: 'number' }
}

interface FieldDefinition {
  name: string
  number: number
  typeName: string
  repeated: boolean
  packed: boolean
}

interface MessageDefinition {
  kind: 'message'
  name: string
  fields: FieldDefinition[]
}

interface EnumDefinition {
  kind: 'enum'
  name: string
  values: [string, number][]
}

type Definition = MessageDefinition | EnumDefinition

const root = join(import.meta.dirname, '..')
const definitions = new Map<string, Definition>()

for (const file of ['WAProto.proto', 'extra.proto']) {
  parse(tokenize(readFileSync(join(root, 'proto', file), 'utf8')))
}
const reachable = collectReachable()
writeFileSync(join(root, 'src/proto/schema.ts'), renderSchema())
writeFileSync(join(root, 'src/proto/types.ts'), renderTypes())
console.log(`${reachable.length} of ${definitions.size} definitions written`)

function tokenize(text: string): string[] {
  const withoutComments = text.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
  return withoutComments.match(/[\w.]+|"[^"]*"|[{}[\]=;<>,-]/g) ?? []
}

function parse(tokens: string[]): void {
  let index = 0
  const next = () => tokens[index++]
  const expect = (token: string) => {
    const found = next()
    if (found !== token) throw new Error(`Expected "${token}" and found "${found}"`)
  }
  const skipStatement = () => {
    while (next() !== ';');
  }

  while (index < tokens.length) {
    const token = next()
    if (token === 'message') parseMessage('')
    else if (token === 'enum') parseEnum('')
    else skipStatement()
  }

  function parseEnum(scope: string): void {
    const definition: EnumDefinition = { kind: 'enum', name: scope + next(), values: [] }
    definitions.set(definition.name, definition)
    expect('{')
    for (let token = next(); token !== '}'; token = next()) {
      if (token === 'option' || token === 'reserved') {
        skipStatement()
        continue
      }
      expect('=')
      const sign = tokens[index] === '-' ? -1 : 1
      if (sign === -1) index++
      definition.values.push([token, sign * Number(next())])
      skipStatement()
    }
  }

  function parseMessage(scope: string): void {
    const definition: MessageDefinition = { kind: 'message', name: scope + next(), fields: [] }
    definitions.set(definition.name, definition)
    expect('{')
    parseBody(definition)
  }

  function parseBody(definition: MessageDefinition): void {
    for (let token = next(); token !== '}'; token = next()) {
      if (token === 'message') parseMessage(`${definition.name}.`)
      else if (token === 'enum') parseEnum(`${definition.name}.`)
      else if (token === 'oneof') {
        next()
        expect('{')
        parseBody(definition)
      } else if (token === 'reserved' || token === 'option') skipStatement()
      else if (token === 'map') parseMap(definition)
      else parseField(definition, token)
    }
  }

  function parseField(definition: MessageDefinition, first: string): void {
    const hasLabel = first === 'optional' || first === 'repeated' || first === 'required'
    const typeName = hasLabel ? next() : first
    const name = next()
    expect('=')
    const number = Number(next())
    let packed = false
    for (let token = next(); token !== ';'; token = next()) {
      if (token === 'packed') {
        expect('=')
        packed = next() === 'true'
      }
    }
    definition.fields.push({
      name: toCamelCase(name),
      number,
      typeName,
      repeated: first === 'repeated',
      packed
    })
  }

  // On the wire a map is a repeated message with fields "key" and "value".
  function parseMap(definition: MessageDefinition): void {
    expect('<')
    const keyType = next()
    expect(',')
    const valueType = next()
    expect('>')
    const name = toCamelCase(next())
    expect('=')
    const number = Number(next())
    skipStatement()
    const entryName = `${name[0].toUpperCase()}${name.slice(1)}Entry`
    definitions.set(`${definition.name}.${entryName}`, {
      kind: 'message',
      name: `${definition.name}.${entryName}`,
      fields: [
        { name: 'key', number: 1, typeName: keyType, repeated: false, packed: false },
        { name: 'value', number: 2, typeName: valueType, repeated: false, packed: false }
      ]
    })
    definition.fields.push({ name, number, typeName: entryName, repeated: true, packed: false })
  }
}

function toCamelCase(name: string): string {
  return name.replace(/_+([a-zA-Z0-9])/g, (_, letter: string) => letter.toUpperCase())
}

function resolve(scope: string, typeName: string): Definition {
  for (let prefix = scope; ; prefix = prefix.slice(0, Math.max(prefix.lastIndexOf('.'), 0))) {
    const found = definitions.get(prefix ? `${prefix}.${typeName}` : typeName)
    if (found) return found
    if (!prefix) throw new Error(`Unknown type ${typeName} in ${scope}`)
  }
}

function collectReachable(): Definition[] {
  const seen = new Set<string>()
  const pending = [...ROOTS]
  while (pending.length > 0) {
    const name = pending.pop()!
    if (seen.has(name)) continue
    const definition = definitions.get(name)
    if (!definition) throw new Error(`Unknown root ${name}`)
    seen.add(name)
    if (definition.kind === 'enum') continue
    for (const field of definition.fields) {
      if (!SCALARS[field.typeName]) pending.push(resolve(name, field.typeName).name)
    }
  }
  return [...seen].sort().map(name => definitions.get(name)!)
}

function renderSchema(): string {
  const messages = reachable.filter(definition => definition.kind === 'message')
  const indexes = new Map(messages.map((message, index) => [message.name, index]))
  const lines = messages.map(message => {
    const fields = message.fields.map(field => {
      const repeated = field.packed ? '#' : field.repeated ? '*' : ''
      return `${field.number}${field.name}:${repeated}${typeCode(message.name, field, indexes)}`
    })
    return `${message.name} ${fields.join(' ')}`
  })
  return [
    '// Generated by scripts/generate-proto.ts. Do not edit.',
    '//',
    '// One message per line: "Name <number><field>:<type>".',
    '// Types: one letter per scalar, a line index for messages; "*" repeated, "#" packed.',
    `export const SCHEMA = \`${lines.join('\n')}\``,
    ''
  ].join('\n')
}

function typeCode(scope: string, field: FieldDefinition, indexes: Map<string, number>): string {
  const scalar = SCALARS[field.typeName]
  if (scalar) return scalar.code
  const target = resolve(scope, field.typeName)
  return target.kind === 'enum' ? 'i' : String(indexes.get(target.name))
}

function renderTypes(): string {
  interface Scope {
    definition?: Definition
    children: Map<string, Scope>
  }
  const tree: Scope = { children: new Map() }
  for (const definition of reachable) {
    let scope = tree
    for (const part of definition.name.split('.')) {
      if (!scope.children.has(part)) scope.children.set(part, { children: new Map() })
      scope = scope.children.get(part)!
    }
    scope.definition = definition
  }

  const lines = [
    '// Generated by scripts/generate-proto.ts. Do not edit.',
    '',
    '/** A 64-bit integer: a number when it is exact, a bigint beyond 2^53. */',
    'export type Int64 = number | bigint',
    ''
  ]
  for (const [name, scope] of tree.children) renderScope(name, scope, '')
  return lines.join('\n')

  function renderScope(name: string, scope: Scope, indent: string): void {
    const { definition, children } = scope
    if (definition?.kind === 'enum') {
      const values = definition.values.map(([key, value]) => `${key} = ${value}`).join(', ')
      lines.push(`${indent}/** ${values} */`, `${indent}export type ${name} = number`)
    } else if (definition) {
      lines.push(`${indent}export interface ${name} {`)
      for (const field of definition.fields) {
        const type = typeScriptType(definition.name, field.typeName)
        lines.push(`${indent}  ${field.name}?: ${type}${field.repeated ? '[]' : ''}`)
      }
      lines.push(`${indent}}`)
    }
    if (children.size > 0) {
      lines.push(`${indent}export namespace ${name} {`)
      for (const [childName, child] of children) renderScope(childName, child, `${indent}  `)
      lines.push(`${indent}}`)
    }
  }
}

function typeScriptType(scope: string, typeName: string): string {
  return SCALARS[typeName]?.type ?? resolve(scope, typeName).name
}
