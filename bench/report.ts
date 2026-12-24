import { nameOf, type Case } from './cases.ts'
import { LIBRARIES, type LibraryName } from './libraries.ts'
import type { Results } from './results.ts'
import type { Summary } from './statistics.ts'

export type Language = 'en' | 'es'
type Text = Record<Language, string>
type Unit = 'µs' | 'ms' | 'KiB' | 'MiB' | 'count'

interface Row {
  measure: string
  unit: Unit
  label: Text
}

interface Table {
  of: Pick<Case, 'scenario' | 'storage'>
  title: Text
  rows: readonly Row[]
}

const NAMES: Record<LibraryName, string> = {
  argotic: 'Argotic',
  baileys: 'Baileys'
}

const LOCALES: Record<Language, string> = { en: 'en', es: 'es' }

const STORES = {
  memory: { en: 'store in memory', es: 'almacén en memoria' },
  sqlite: { en: 'store in SQLite', es: 'almacén en SQLite' }
} as const

const CONVERSATION: readonly Row[] = [
  {
    measure: 'inbound',
    unit: 'ms',
    label: {
      en: 'Incoming text, from the socket to the event',
      es: 'Texto entrante, del socket al evento'
    }
  },
  {
    measure: 'outbound',
    unit: 'ms',
    label: {
      en: 'Outgoing text, from `send()` to the socket',
      es: 'Texto saliente, de `send()` al socket'
    }
  }
]

const RATES: readonly Row[] = [
  {
    measure: 'inboundRate',
    unit: 'count',
    label: { en: 'Incoming texts per second', es: 'Textos entrantes por segundo' }
  },
  {
    measure: 'outboundRate',
    unit: 'count',
    label: { en: 'Outgoing texts per second', es: 'Textos salientes por segundo' }
  }
]

const FLOOD: readonly Row[] = [
  ...RATES,
  {
    measure: 'inboundBusy',
    unit: 'ms',
    label: {
      en: 'Event loop occupied by each incoming text',
      es: 'Bucle de eventos ocupado por cada texto entrante'
    }
  },
  {
    measure: 'outboundBusy',
    unit: 'ms',
    label: {
      en: 'Event loop occupied by each outgoing text',
      es: 'Bucle de eventos ocupado por cada texto saliente'
    }
  },
  {
    measure: 'inboundCpu',
    unit: 'ms',
    label: {
      en: 'Processor for each incoming text, all threads',
      es: 'Procesador por texto entrante, todos los hilos'
    }
  },
  {
    measure: 'outboundCpu',
    unit: 'ms',
    label: {
      en: 'Processor for each outgoing text, all threads',
      es: 'Procesador por texto saliente, todos los hilos'
    }
  }
]

const SESSION: readonly Row[] = [
  {
    measure: 'sessionRss',
    unit: 'KiB',
    label: { en: 'Memory for each session', es: 'Memoria por sesión' }
  },
  {
    measure: 'totalRss',
    unit: 'MiB',
    label: {
      en: 'Memory of a process with 100 sessions',
      es: 'Memoria de un proceso con 100 sesiones'
    }
  }
]

const STARTUP: readonly Row[] = [
  {
    measure: 'load',
    unit: 'ms',
    label: {
      en: 'Loading the library and opening its store',
      es: 'Cargar la librería y abrir su almacén'
    }
  },
  {
    measure: 'connect',
    unit: 'ms',
    label: {
      en: 'Connecting a session that was already linked',
      es: 'Conectar una sesión que ya estaba vinculada'
    }
  }
]

const TABLES: readonly Table[] = [
  {
    of: { scenario: 'conversation', storage: 'memory' },
    title: { en: 'A text in a 1:1 chat', es: 'Un texto en un chat 1:1' },
    rows: CONVERSATION
  },
  {
    of: { scenario: 'conversation', storage: 'sqlite' },
    title: { en: 'A text in a 1:1 chat', es: 'Un texto en un chat 1:1' },
    rows: CONVERSATION
  },
  {
    of: { scenario: 'flood', storage: 'memory' },
    title: { en: 'As many texts as possible', es: 'Tantos textos como sea posible' },
    rows: FLOOD
  },
  {
    of: { scenario: 'flood', storage: 'sqlite' },
    title: { en: 'As many texts as possible', es: 'Tantos textos como sea posible' },
    rows: FLOOD
  },
  {
    of: { scenario: 'memory', storage: 'sqlite' },
    title: { en: 'Memory with 100 sessions', es: 'Memoria con 100 sesiones' },
    rows: [
      {
        measure: 'libraryHeap',
        unit: 'MiB',
        label: { en: 'Loading the library, heap', es: 'Cargar la librería, heap' }
      },
      {
        measure: 'libraryRss',
        unit: 'MiB',
        label: { en: 'Loading the library, RSS', es: 'Cargar la librería, RSS' }
      },
      {
        measure: 'sessionHeap',
        unit: 'KiB',
        label: { en: 'Each session, heap', es: 'Cada sesión, heap' }
      },
      {
        measure: 'sessionRss',
        unit: 'KiB',
        label: { en: 'Each session, RSS', es: 'Cada sesión, RSS' }
      },
      {
        measure: 'totalRss',
        unit: 'MiB',
        label: { en: 'The whole process, RSS', es: 'Todo el proceso, RSS' }
      }
    ]
  },
  {
    of: { scenario: 'startup', storage: 'sqlite' },
    title: { en: 'Starting a bot', es: 'Arranque de un bot' },
    rows: STARTUP
  },
  {
    of: { scenario: 'signal' },
    title: { en: 'Signal encryption', es: 'Cifrado Signal' },
    rows: [
      {
        measure: 'encrypt',
        unit: 'µs',
        label: { en: 'Encrypt in the same chain', es: 'Cifrar en la misma cadena' }
      },
      {
        measure: 'decrypt',
        unit: 'µs',
        label: { en: 'Decrypt in the same chain', es: 'Descifrar en la misma cadena' }
      },
      {
        measure: 'answer',
        unit: 'µs',
        label: {
          en: 'Decrypt and answer, with new keys on both sides',
          es: 'Descifrar y responder, con claves nuevas en ambos lados'
        }
      },
      {
        measure: 'encryptGroup',
        unit: 'µs',
        label: { en: 'Encrypt for a group', es: 'Cifrar para un grupo' }
      },
      {
        measure: 'decryptGroup',
        unit: 'µs',
        label: { en: 'Decrypt from a group', es: 'Descifrar de un grupo' }
      }
    ]
  },
  {
    of: { scenario: 'codec' },
    title: { en: 'Codecs', es: 'Códecs' },
    rows: [
      {
        measure: 'decodeText',
        unit: 'µs',
        label: { en: 'Decode an incoming text', es: 'Decodificar un texto entrante' }
      },
      {
        measure: 'encodeText',
        unit: 'µs',
        label: {
          en: 'Encode an outgoing text for three devices',
          es: 'Codificar un texto saliente para tres dispositivos'
        }
      },
      {
        measure: 'encodeReceipt',
        unit: 'µs',
        label: { en: 'Encode a receipt', es: 'Codificar un acuse de recibo' }
      },
      {
        measure: 'decodeMessage',
        unit: 'µs',
        label: {
          en: 'Decode the content of a text (protobuf)',
          es: 'Decodificar el contenido de un texto (protobuf)'
        }
      },
      {
        measure: 'encodeMessage',
        unit: 'µs',
        label: {
          en: 'Encode the content of a text (protobuf)',
          es: 'Codificar el contenido de un texto (protobuf)'
        }
      },
      {
        measure: 'decodeGroup',
        unit: 'µs',
        label: {
          en: 'Decode a group with 256 members',
          es: 'Decodificar un grupo de 256 miembros'
        }
      }
    ]
  }
]

/** Every table, one for each case that was measured. */
export function renderReport(results: Results, language: Language): string {
  const measured = TABLES.filter(({ of }) => nameOf(of) in results.cases)
  const sections = measured.map(({ of, title, rows }) => {
    const store = of.storage ? ` (${STORES[of.storage][language]})` : ''
    const body = rows.map(row => renderRow(results, nameOf(of), row, language))
    return `### ${title[language]}${store}\n\n${renderTable(results, body)}`
  })
  return [renderEnvironment(results, language), ...sections].join('\n\n')
}

/** What matters most, in a single table. */
export function renderSummary(results: Results, language: Language): string {
  const rows = [
    ...CONVERSATION.map(row => renderRow(results, 'conversation-sqlite', row, language)),
    ...RATES.map(row => renderRow(results, 'flood-sqlite', row, language)),
    ...SESSION.map(row => renderRow(results, 'memory-sqlite', row, language)),
    ...STARTUP.map(row => renderRow(results, 'startup-sqlite', row, language))
  ]
  return `${renderTable(results, rows)}\n\n${renderEnvironment(results, language)}`
}

function renderEnvironment({ environment, rounds }: Results, language: Language): string {
  const { date, node, system, processor, threads, memoryGb } = environment
  return {
    en:
      `Measured on ${date} with Node.js ${node}, ${processor} (${threads} threads), ` +
      `${memoryGb} GB of memory and ${system}. Rounds: ${rounds}. ` +
      'Where there are three figures, they are p50 / p95 / p99.',
    es:
      `Medido el ${date} con Node.js ${node}, ${processor} (${threads} hilos), ` +
      `${memoryGb} GB de memoria y ${system}. Rondas: ${rounds}. ` +
      'Donde hay tres cifras, son p50 / p95 / p99.'
  }[language]
}

function renderTable({ environment }: Results, rows: readonly string[]): string {
  const titles = LIBRARIES.map(library => `${NAMES[library]} ${environment.libraries[library]}`)
  return [`| | ${titles.join(' | ')} |`, `|---${'|--:'.repeat(titles.length)}|`, ...rows].join('\n')
}

function renderRow(
  results: Results,
  name: string,
  { label, measure, unit }: Row,
  language: Language
): string {
  const cells = LIBRARIES.map(library =>
    renderValue(results.cases[name][library][measure], unit, language)
  )
  const suffix = unit === 'count' ? '' : ` (${unit})`
  return `| ${label[language]}${suffix} | ${cells.join(' | ')} |`
}

function renderValue(value: Summary | number, unit: Unit, language: Language): string {
  const { format } = new Intl.NumberFormat(LOCALES[language], { maximumSignificantDigits: 3 })
  if (typeof value !== 'number') return [value.p50, value.p95, value.p99].map(format).join(' / ')
  if (unit === 'KiB') return format(value / 2 ** 10)
  return format(unit === 'MiB' ? value / 2 ** 20 : value)
}
