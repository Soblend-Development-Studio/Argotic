<p align="center">
  <img src="https://raw.githubusercontent.com/Soblend-Development-Studio/Argotic/main/assets/icon/argotic-icon.svg" alt="" width="112">
</p>

<h1 align="center">Argotic</h1>

<p align="center">Developed By Soblend Development Studio · <a href="README.md">English</a></p>

<p align="center"><a href="https://www.npmjs.com/package/argotic"><img src="https://img.shields.io/npm/v/argotic?color=F2401B" alt="npm"></a></p>

Argotic conecta Node.js con WhatsApp como un dispositivo vinculado, para escribir bots y automatizaciones. Tiene su propia implementación del protocolo de WhatsApp Web, escrita en TypeScript, y ninguna dependencia en ejecución.

> **Estado del proyecto.** Esta es la versión 0.1. Todo lo que se describe aquí está probado contra un servidor simulado, al que también se conecta Baileys. La mayor parte se ha probado además en WhatsApp, con una sola cuenta: vinculación con QR, mensajes, archivos, grupos, comunidades, estados, historial, llamadas y reconexión. En [Limitaciones](#limitaciones) está lo que no.

## Instalación

```sh
npm install argotic
```

Necesita Node.js 22.13 o posterior.

## Un bot

```js
// bot.mjs
import { Client, renderQr } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const client = new Client({ store: sqliteStore('bot.db') })

client.on('qr', ({ text }) => console.log(renderQr(text)))

client.on('message', async message => {
  if (message.text === 'ping') await message.reply('pong')
})

await client.connect()
console.log(`Conectado como ${client.account?.phone}`)
```

`node bot.mjs` dibuja un código QR. Escanéalo desde el teléfono, en *Dispositivos vinculados*. La sesión se guarda en `bot.db`, así que la próxima vez se conecta sin pedir nada, y si se pierde la conexión vuelve sola.

Para vincularlo sin cámara, pide un código. Se escribe en el teléfono, en *Dispositivos vinculados → Vincular con el número de teléfono*:

```js
import { Client } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const client = new Client({ store: sqliteStore('bot.db') })

// Este evento significa que el cliente todavía no está vinculado.
client.once('qr', async () => {
  const code = await client.requestPairingCode('5215550000000')
  console.log(`Escribe este código en el teléfono: ${code}`)
})

await client.connect()
```

## Qué hace

- **Mensajes**: texto, respuestas, menciones, reacciones, ediciones, eliminaciones, encuestas, eventos, ubicación, contactos, mensajes fijados y temporales, y archivos que se envían y se reciben en streaming.
- **Chats**: grupos, comunidades, canales, estados, historial, y silenciar, fijar o archivar.
- **Cuenta**: perfil, privacidad, bloqueos, presencia, contactos y llamadas, que se pueden rechazar.
- **Cola de envío**: prioridades, límites por sesión, reintentos y claves que evitan enviar dos veces el mismo mensaje.
- **Bots**: middleware, plugins y un router de comandos.
- **Muchas sesiones** en un solo proceso, con memoria, SQLite, PostgreSQL o Redis como almacén.
- **Métricas y trazas**, sin coste mientras nadie las usa.
- **Un servidor simulado** para probar bots sin una cuenta de WhatsApp.

Los eventos, los contenidos y los errores están tipados por completo. La [guía](docs/guia.md) lo explica todo con ejemplos.

## Comandos

```js
import { Client, CommandRouter, renderQr } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const client = new Client({ store: sqliteStore('bot.db') })
const router = new CommandRouter('!')

router.command('suma', async ({ args, message }) => {
  const total = args.reduce((sum, number) => sum + Number(number), 0)
  await message.reply(`Total: ${total}`)
})

router.command('ayuda', async ({ message }) => {
  await message.reply(router.commands.map(({ name }) => `!${name}`).join('\n'))
})

client.use(router.middleware)
client.on('qr', ({ text }) => console.log(renderQr(text)))
await client.connect()
```

## Muchas sesiones

```js
import { SessionManager, renderQr } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const sessions = new SessionManager({
  store: sqliteStore('sessions.db'),
  setup(client) {
    client.on('qr', ({ text }) => console.log(client.name, renderQr(text)))
    client.on('message', message => console.log(client.name, message.sender.name, message.text))
  }
})

// Conecta las sesiones que ya están vinculadas.
await sessions.start()

// Añade otra.
await sessions.open('tienda-42').connect()
```

## Probar un bot

`argotic/testing` tiene un servidor que funciona como el de WhatsApp, con teléfonos simulados que escanean códigos, escriben, reaccionan y contestan. Habla el protocolo real, con su cifrado, así que el bot no nota la diferencia.

```js
// bot.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Client, memoryStore } from 'argotic'
import { MockServer } from 'argotic/testing'

test('responde a ping', async context => {
  const server = await MockServer.start()
  const client = new Client({ store: memoryStore(), server })
  context.after(async () => {
    await client.close()
    await server.stop()
  })
  client.on('message', async message => {
    if (message.text === 'ping') await message.reply('pong')
  })

  const shop = server.phone('5215550000001')
  client.once('qr', ({ text }) => shop.scan(text))
  await client.connect()

  const customer = server.phone('5215550000002', { name: 'Ana' })
  await customer.send(shop, 'ping')
  const answer = await customer.next('message')
  assert.equal(answer.text, 'pong')
})
```

## Si vienes de Baileys

Una sesión vinculada con Baileys se puede traer sin volver a escanear. Detén antes Baileys, porque dos clientes no pueden usar la misma sesión.

```js
import { importBaileysSession } from 'argotic/migrate/baileys'
import { sqliteStore } from 'argotic/store/sqlite'
import { useMultiFileAuthState } from 'baileys'

const { state } = await useMultiFileAuthState('auth_info_baileys')
await importBaileysSession(state, { store: sqliteStore('bot.db') })
```

## Benchmarks

Argotic y Baileys reciben la misma carga, en la misma máquina y desde el mismo servidor simulado, que corre en otro proceso. `npm run bench` repite la comparación. En [docs/benchmarks.md](docs/benchmarks.md) están el método, todas las tablas y los casos en que Argotic es más lenta.

<!-- benchmarks -->

|                                                  |        Argotic 0.1.0 |      Baileys 7.3.0 |
| ------------------------------------------------ | -------------------: | -----------------: |
| Texto entrante, del socket al evento (ms)        | 0,454 / 0,782 / 1,06 | 2,06 / 3,25 / 4,56 |
| Texto saliente, de `send()` al socket (ms)       |  0,879 / 1,69 / 3,25 | 2,54 / 4,45 / 6,55 |
| Textos entrantes por segundo                     |                 4970 |                650 |
| Textos salientes por segundo                     |                 3510 |                198 |
| Memoria por sesión (KiB)                         |                  246 |               3460 |
| Memoria de un proceso con 100 sesiones (MiB)     |                  134 |                486 |
| Cargar la librería y abrir su almacén (ms)       |      199 / 258 / 324 |    532 / 751 / 807 |
| Conectar una sesión que ya estaba vinculada (ms) |     27,3 / 36,4 / 46 |    171 / 225 / 291 |

Medido el 2026-12-23 con Node.js 22.23.2, AMD Ryzen 5 7520U with Radeon Graphics (8 hilos), 15 GB de memoria y Windows 11 Pro (x64). Rondas: 5. Donde hay tres cifras, son p50 / p95 / p99.

<!-- /benchmarks -->

Estas cifras son solo lo que hace cada librería en la máquina. Lo que tarda un mensaje en viajar y lo que necesita WhatsApp para entregarlo es igual para las dos, y se mide aparte.

## Limitaciones

- Argotic no tiene relación con WhatsApp. Sus condiciones no permiten clientes no oficiales, y las cuentas que usan uno pueden ser bloqueadas. No la uses para escribir a personas que no lo esperan.
- La vinculación con código, publicar en canales, entrar en grupos y cambiar el perfil, la privacidad o los contactos de la cuenta solo se han probado contra el servidor simulado.
- No hace llamadas ni las contesta. Solo puede rechazarlas.
- No tiene el cifrado poscuántico que WhatsApp está introduciendo. Las conexiones y los chats usan el habitual.
- No crea miniaturas ni convierte archivos: las imágenes, los videos y los stickers tienen que estar listos para enviarse.
- No admite listas de difusión, álbumes ni los mensajes de los asistentes de Meta. En la guía está [la lista completa](docs/guia.md#qué-falta).

## Documentación

- [Guía](docs/guia.md): todas las funciones, con ejemplos.
- [Benchmarks](docs/benchmarks.md), [arquitectura](docs/architecture.md) e [investigación](docs/research.md).
- [Ejemplos](examples).

## Licencia

[MIT](LICENSE). Las definiciones protobuf de WhatsApp y su diccionario proceden de Baileys, como explica [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
