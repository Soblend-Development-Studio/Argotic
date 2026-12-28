# Guía de Argotic

*Developed By Soblend Development Studio* · [English](guide.md)

En los ejemplos, `client` es un cliente ya conectado, `message` es un mensaje que ha recibido y `group` es la dirección de un grupo, como `120363000000000001@g.us`. Los números son de teléfono, con el código de su país.

- [Conectar](#conectar)
- [Almacenes](#almacenes)
- [Recibir](#recibir)
- [Enviar](#enviar)
- [Archivos](#archivos)
- [Actuar sobre los mensajes](#actuar-sobre-los-mensajes)
- [La cola de envío](#la-cola-de-envío)
- [Grupos y comunidades](#grupos-y-comunidades)
- [Canales y estados](#canales-y-estados)
- [La cuenta](#la-cuenta)
- [Historial](#historial)
- [Middleware, plugins y comandos](#middleware-plugins-y-comandos)
- [Muchas sesiones](#muchas-sesiones)
- [Errores](#errores)
- [Métricas y trazas](#métricas-y-trazas)
- [Pruebas](#pruebas)
- [Venir desde Baileys](#venir-desde-baileys)
- [Lo que no tiene método](#lo-que-no-tiene-método)
- [Qué falta](#qué-falta)

## Conectar

```js
import { Client, renderQr } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const client = new Client({
  store: sqliteStore('bot.db'),
  device: { name: 'Mi tienda', browser: 'chrome' }
})

client.on('qr', ({ text }) => console.log(renderQr(text)))
client.on('connection', state => console.log(state.status))

await client.connect()
```

`connect()` se resuelve cuando se pueden enviar mensajes. La primera vez, eso ocurre después de que alguien vincule el cliente. Desde entonces sigue conectado hasta que se llame a `close()`: si se pierde la conexión, lo intenta de nuevo con esperas cada vez más largas.

### Vincular

Mientras el cliente no está vinculado, llega un evento `qr` cada vez que hay un código nuevo. `text` es lo que tiene que decir el código. `renderQr(text)` lo dibuja para una terminal, y `encodeQr(text)` devuelve sus cuadros para dibujarlo en cualquier otro sitio. Si nadie escanea ninguno, `connect()` falla con `PAIRING_FAILED` y se puede volver a llamar.

`requestPairingCode(phone)` devuelve en su lugar un código de 8 caracteres, que se escribe en el teléfono. Con un segundo argumento se elige el código: 8 letras o cifras, menos 0, I, O y U.

### Situaciones

El evento `connection` dice cómo está la conexión, y también `client.connection`:

| `status` | Significado |
| --- | --- |
| `connecting` | Está abriendo una conexión |
| `open` | Se pueden enviar mensajes |
| `reconnecting` | Se perdió la conexión. `attempt` y `delayMs` dicen cuándo lo intenta otra vez, y `reason`, por qué se perdió |
| `closed` | No lo volverá a intentar. `reason` dice por qué, o es `undefined` si se llamó a `close()` |

Una sesión se acaba cuando el teléfono la desvincula (`LOGGED_OUT`), cuando otro proceso usa la misma (`SESSION_REPLACED`) o cuando WhatsApp bloquea la cuenta (`BANNED`).

```js
client.on('connection', state => {
  if (state.status !== 'closed' || !state.reason) return
  console.error(`La sesión se acabó: ${state.reason.code}`)
})
```

`close()` desconecta y deja la sesión lista para la próxima vez. Cuando termina, todo está guardado y el cliente ya no usa su almacén. `logout()` desvincula el cliente de la cuenta y borra todo lo que estaba guardado de ella.

### Opciones

| Opción | Por defecto | |
| --- | --- | --- |
| `store` | | Dónde se guarda la sesión. Ver [Almacenes](#almacenes) |
| `session` | `'main'` | Nombre de la sesión en el almacén, que puede tener muchas |
| `device` | `{ name: 'Argotic', browser: 'chrome' }` | Cómo muestra el teléfono este cliente en su lista de dispositivos vinculados. El navegador puede ser `chrome`, `edge`, `firefox`, `opera` o `safari` |
| `online` | `false` | Aparecer en línea. Mientras tanto, el teléfono no muestra notificaciones |
| `history` | `'off'` | Mensajes antiguos que llegan al vincular el cliente: `'recent'` o `'full'`. Ver [Historial](#historial) |
| `converter` | | Hace stickers y miniaturas. Ver [Stickers y miniaturas](#stickers-y-miniaturas) |
| `queue` | | Ritmo de lo que se envía. Ver [La cola de envío](#la-cola-de-envío) |
| `reconnect` | `{ attempts: Infinity, minDelayMs: 500, maxDelayMs: 60000 }` | Esperas entre intentos, que son aleatorias entre esos límites |
| `proxy` | | `http://`, `https://` o `socks5://`, con usuario y contraseña si hacen falta. Los archivos también pasan por él |
| `ca` | | Autoridades de certificación adicionales |
| `connectTimeoutMs` | `20000` | Cuánto esperar una conexión |
| `queryTimeoutMs` | `30000` | Cuánto esperar cada respuesta de WhatsApp |
| `version` | | Versión de WhatsApp Web que declara. Si WhatsApp dice que es demasiado antigua, el cliente averigua la actual y usa esa |
| `server` | | Otro servidor, como el [simulado](#pruebas) |

## Almacenes

El almacén guarda las claves de la cuenta y todo lo que tiene que sobrevivir a un reinicio. Quien pueda leerlo puede usar la sesión.

| Almacén | Se importa de | Necesita |
| --- | --- | --- |
| `memoryStore()` | `argotic` | Nada. Las sesiones se pierden cuando termina el proceso |
| `sqliteStore('bot.db')` | `argotic/store/sqlite` | Nada: usa el SQLite de Node.js. Node.js 22 avisa de que es experimental |
| `postgresStore('postgres://usuario:clave@host/base')` | `argotic/store/postgres` | `npm install pg` |
| `redisStore('redis://host:6379')` | `argotic/store/redis` | `npm install ioredis` |

En todos caben muchas sesiones. También aceptan una conexión ya abierta, que el almacén no cierra:

```js
import Database from 'better-sqlite3'
import { postgresStore } from 'argotic/store/postgres'
import { sqliteStore } from 'argotic/store/sqlite'
import pg from 'pg'

const local = sqliteStore(new Database('bot.db'))
const shared = postgresStore({ connection: new pg.Pool({ max: 20 }), table: 'whatsapp' })
```

Antes de que salga un mensaje, o de confirmarlo, hay que guardar lo que cambia. En memoria y en SQLite es inmediato. Con PostgreSQL o Redis es una ida y vuelta a la base de datos, que comparten los mensajes que coinciden.

Dos procesos no pueden usar la misma sesión a la vez. Para usar otra base de datos, implementa el tipo `Store`: `get`, `list`, `commit`, `clear`, `sessions` y `close`. Solo `commit` tiene una dificultad, porque tiene que aplicar todas sus escrituras o ninguna.

## Recibir

```js
client.on('message', async message => {
  if (message.fromMe) return
  console.log(`${message.sender.name}: ${message.text}`)
  await message.markRead()
})
```

Los eventos `message` son los mensajes de los chats privados y de los grupos. Los que se escriben desde el teléfono, o desde otros dispositivos vinculados, también llegan, con `fromMe`. Los que envía este cliente, no.

| Propiedad | |
| --- | --- |
| `id`, `chat` | Identifican el mensaje |
| `sender` | Quién lo escribió: `jid`, `phone`, `lid`, `username` y `name` |
| `text` | El texto, o el pie de un archivo |
| `content` | Lo que tiene. `content.type` dice qué es |
| `timestamp` | Cuándo se envió |
| `isGroup`, `fromMe`, `forwarded` | |
| `mentions`, `mentionsMe` | Direcciones de las personas mencionadas, y si esta cuenta es una de ellas |
| `quoted` | El mensaje al que responde |
| `album` | El `id` del mensaje que anunció el álbum, si es parte de uno |
| `expiresIn` | Segundos que dura, en los chats con mensajes temporales |
| `raw` | El mensaje tal como viaja en el protocolo |

`content.type` es `text`, `image`, `video`, `audio`, `document`, `sticker`, `location`, `contacts`, `poll`, `event`, `groupInvite`, `album` (cuántas fotos y videos vienen después), `choice` (un botón o una opción de una lista) o `unsupported`. TypeScript sabe lo que tiene cada uno:

```js
client.on('message', ({ content }) => {
  switch (content.type) {
    case 'location':
      console.log(content.latitude, content.longitude)
      break
    case 'poll':
      console.log(content.question, content.options)
      break
    case 'unsupported':
      console.log(`WhatsApp lo llama ${content.kind}`)
      break
  }
})
```

### Personas

WhatsApp está sustituyendo los números de teléfono por identificadores privados, llamados LID. Quien tiene nombre de usuario puede ocultar su número, y en algunos grupos no se muestra el de nadie. `jid` es la dirección por número de teléfono si se conoce, y la privada si no. Cualquiera de las dos, o solo el número, sirve donde se pida una persona.

`phone`, `lid` y `username` son `undefined` cuando no se conocen. Para reconocer a alguien más adelante, guarda su `lid`: el `jid` de la misma persona cambia si muestra u oculta su número.

### Todos los eventos

| Evento | |
| --- | --- |
| `message` | Alguien escribió en privado o en un grupo |
| `edit`, `delete`, `reaction`, `pin` | Le pasó algo a un mensaje, que es `target` |
| `pollVote`, `eventResponse` | Alguien votó, o dijo si va a venir |
| `receipt` | Un mensaje se entregó (`delivered`), se leyó (`read`) o se escuchó (`played`) |
| `disappearingTimer` | Alguien cambió cuánto duran los mensajes de un chat |
| `undecryptable` | Llegó un mensaje que no se puede leer. Si se puede pedir otra copia, ya se ha pedido |
| `status` | Alguien publicó un estado |
| `post`, `channel` | Algo nuevo en un canal, o un cambio en él |
| `group` | Algo cambió en un grupo. `type` dice qué |
| `presence` | Alguien está en línea, escribiendo o grabando |
| `contact`, `chat` | Cambios en los contactos y los chats de la cuenta, hechos casi siempre desde el teléfono |
| `call` | Alguien llama, contesta o cuelga |
| `identity` | Alguien volvió a instalar WhatsApp o cambió de teléfono |
| `history` | Un chat antiguo |
| `connection`, `qr`, `paired`, `caughtUp`, `error` | Lo que le pasa al cliente. `caughtUp` significa que ya se entregó todo lo que llegó mientras no estaba |

### Funciones que escuchan

Pueden ser asíncronas. Los mensajes llegan en orden, y el siguiente no espera a que la función termine con el anterior.

Si una falla, las demás siguen y el cliente emite `error`. Si nadie escucha `error`, es un aviso del proceso. En ningún caso lo detiene, porque en él puede haber otras sesiones.

Un mensaje se confirma a WhatsApp después de llamar a las funciones que lo escuchan. Si el proceso se detiene antes, el mensaje llega otra vez al volver: puede llegar dos veces, pero no se pierde.

## Enviar

```js
await client.send('5215550000002', 'Buenos días')
await client.send(group, 'Buenos días a todos')
await message.reply('Buenos días a ti también')
```

`send()` se resuelve con el mensaje cuando WhatsApp ya lo tiene. El evento `receipt` dice cuándo se entrega y cuándo se lee. Si el número no tiene WhatsApp, falla con `NOT_ON_WHATSAPP`.

`reply()` escribe en el mismo chat y cita el mensaje. Para citar uno de otra forma está la opción `quote`.

```js
await client.send('5215550000002', {
  text: 'El menú está en https://example.com/menu',
  preview: { url: 'https://example.com/menu', title: 'Menú', description: 'De lunes a viernes' }
})

await client.send(group, { text: 'Te toca, @5215550000002', mentions: ['5215550000002'] })

await client.send('5215550000002', {
  location: { latitude: 19.4326, longitude: -99.1332, name: 'Nuestra tienda' }
})

await client.send('5215550000002', {
  contacts: [{ name: 'Luis, reparto', phone: '5215550000003' }]
})
```

### Encuestas y eventos

```js
await client.send(group, {
  poll: { question: '¿Qué pedimos?', options: ['Pizza', 'Sushi', 'Tacos'], selectable: 2 }
})

await client.send(group, {
  event: { name: 'Cena del equipo', startsAt: new Date('2030-05-01T20:00:00Z') }
})

client.on('pollVote', ({ options, sender, target }) => {
  console.log(`${sender.name} eligió ${options.join(', ')} en ${target.id}`)
})
```

Los votos van cifrados con una clave que viene en la encuesta, así que solo pueden leerlos las sesiones que enviaron o recibieron la encuesta.

### Otros contenidos

| Contenido | |
| --- | --- |
| `{ forward: message }` | Otro mensaje, marcado como reenviado |
| `{ invite: { group, name, code, expiresAt } }` | Una invitación a un grupo, para quien no se puede añadir |
| `{ raw }` | Un mensaje del protocolo, para lo que no tiene atajo. Su tipo es `proto.Message` |

### Opciones al enviar

| Opción | |
| --- | --- |
| `quote` | El mensaje al que se responde |
| `expiresIn` | Segundos que dura. Por defecto, lo que diga el chat. Con `0` se queda |
| `priority`, `idempotencyKey` | Ver [La cola de envío](#la-cola-de-envío) |
| `id` | Identificador del mensaje, si tiene que ser uno concreto |
| `waitForServer` | Con `false`, `send()` termina en cuanto sale el mensaje |

### Responder más rápido

`send()` espera a que WhatsApp confirme, y eso es casi todo lo que tarda: un viaje de ida y vuelta por internet. Si el bot no necesita esa confirmación, puede seguir antes:

```js
await message.reply('Voy a buscarlo', { waitForServer: false })
```

El mensaje no llega antes a la otra persona. Lo que cambia es que el bot no se queda esperando. Si algo falla después, llega como un evento `error`.

Contestar a quien te escribe es igual de rápido desde la primera vez. El primer mensaje a un grupo, o a alguien que nunca ha escrito, tarda más, porque antes hay que pedir sus claves. Si sabes a quién vas a escribir, pídelas antes:

```js
await client.prepare('5215550000002')
await client.prepare(group)
```

Si esa persona usa también WhatsApp Web, el primer mensaje puede aparecer ahí un instante después que en su teléfono.

## Archivos

Un archivo puede ser una ruta, una dirección, los propios bytes o cualquier cosa que los dé poco a poco, como un stream.

```js
import { createReadStream } from 'node:fs'

await client.send('5215550000002', { image: { path: 'photo.jpg' }, caption: 'Ya llegó' })
await client.send('5215550000002', { video: { path: 'video.mp4' }, gif: true })
await client.send('5215550000002', { audio: { path: 'voice.ogg' }, voice: true })
await client.send('5215550000002', { sticker: { path: 'sticker.webp' } })
await client.send('5215550000002', {
  document: createReadStream('invoice.pdf'),
  fileName: 'Factura 1024.pdf',
  mimeType: 'application/pdf'
})
```

Se cifran y se suben por partes, así que un archivo nunca tiene que caber en memoria. Las dimensiones, la duración y el tipo se leen del archivo si se conoce su formato. Un texto solo nunca se toma como una ruta, porque podría haberlo escrito otra persona para que el bot enviara sus propios archivos.

Para enviar varias fotos y videos juntos:

```js
await client.sendAlbum('5215550000002', [
  { image: { path: 'photo.jpg' }, caption: 'Así quedó' },
  { image: { path: 'avatar.jpg' } }
])
```

`message.replyAlbum()` hace lo mismo como respuesta. Se sube todo antes de enviar nada: el álbum llega entero o no llega.

### Stickers y miniaturas

Los archivos se envían como están: un sticker tiene que ser WebP de 512 por 512 píxeles, y una nota de voz, Ogg con Opus. Con un `converter` no hace falta prepararlos.

```sh
npm install sharp
```

```js
import { Client } from 'argotic'
import { sharpConverter } from 'argotic/converter'
import { sqliteStore } from 'argotic/store/sqlite'

const client = new Client({
  store: sqliteStore('bot.db'),
  converter: sharpConverter()
})
```

Desde entonces cualquier imagen o GIF sirve de sticker, y las fotos llevan la imagen pequeña que WhatsApp muestra hasta que se descargan:

```js
client.on('message', async message => {
  if (message.content.type !== 'image' || message.text !== '!sticker') return
  const image = await message.download()
  await message.reply({ sticker: image, pack: 'Mi bot', author: 'Soblend' })
})
```

| Opción de un sticker | |
| --- | --- |
| `pack`, `author`, `emojis` | Lo que se ve al tocarlo. También sin `converter`, si ya es WebP |
| `fit` | `contain` muestra la imagen entera, y es lo normal. `cover` la recorta para llenar el cuadro |
| `shape` | `square`, `rounded` o `circle` |

Los videos y el audio necesitan además [FFmpeg](https://ffmpeg.org/download.html): `sharpConverter({ ffmpeg: 'ffmpeg' })`. Con él hay stickers de hasta 6 segundos desde un video, miniaturas de los videos, y `voice: true` acepta un MP3.

La miniatura se puede dar hecha en `thumbnail`: un JPEG de unos 100 píxeles.

### El mismo archivo muchas veces

Argotic recuerda durante dos días lo que ha subido. Si envías otra vez el mismo archivo, al mismo chat o a otro, no lo sube de nuevo, y sale casi tan rápido como un texto. Si el archivo cambia, lo nota.

Se sube siempre lo que solo se puede ver una vez, lo que va a un canal y lo que pasa de 4 MB si viene de una dirección o de un stream. En las imágenes son 32 MB.

Para tenerlo listo antes de que haga falta, o para usarlo también después de reiniciar, súbelo tú y guarda lo que devuelve:

```js
const menu = await client.media.upload('document', { path: 'invoice.pdf' })

for (const customer of ['5215550000002', '5215550000003']) {
  await client.send(customer, { document: menu, caption: 'El menú de esta semana' })
}
```

Un texto enviado mientras todavía se sube un archivo puede llegar antes que él. Para conservar el orden, espera al primer `send()`.

### Recibir archivos

```js
import { mkdir } from 'node:fs/promises'

await mkdir('received', { recursive: true })

client.on('message', async message => {
  if (message.content.type !== 'image') return
  // El id lo elige quien escribe el mensaje, así que no es seguro como ruta.
  await message.downloadTo(`received/${encodeURIComponent(message.id)}.jpg`)
})
```

`download()` devuelve el archivo en memoria, `downloadTo(path)` lo guarda y `stream()` devuelve un stream. Todos comprueban que lo que llega es lo que se envió. Si una descarga se interrumpe, sigue por donde iba.

`content.file` tiene todo lo necesario para descargar el archivo más adelante. Se puede guardar como JSON y dárselo a `client.media.download`. WhatsApp borra los archivos pasadas unas semanas: `message.download()` le pide entonces al teléfono que lo suba otra vez, y `client.media.download` falla con un `MediaError` cuyo `reason` es `expired`.

Todos estos métodos aceptan `{ signal }`, para interrumpirlos con un `AbortSignal`.

## Actuar sobre los mensajes

```js
const sent = await client.send('5215550000002', 'Tu pedido llegará a las 8')

await sent.edit('Tu pedido llegará a las 9')
await sent.react('👍')
await sent.pin()
await sent.unpin()
await sent.delete()
```

| Método | |
| --- | --- |
| `react(emoji)` | Un texto vacío quita la reacción |
| `edit(text)` | Solo en los mensajes de esta cuenta, durante unos 15 minutos |
| `delete()` | Para todos. En un grupo, los administradores pueden borrar los de otras personas |
| `pin(seconds)`, `unpin()` | Durante un día, si no se dice otra cosa |
| `vote(options)` | En una encuesta. Una lista vacía retira el voto |
| `answerEvent('going', guests)` | `going`, `maybe` o `notGoing` |
| `markRead()`, `markPlayed()` | Los demás lo ven si ambas cuentas lo permiten en su privacidad |

`client` tiene los mismos métodos. Reciben el mensaje, o una referencia a él, que se puede guardar para actuar sobre el mensaje otro día:

```js
const reference = {
  id: message.id,
  chat: message.chat,
  fromMe: message.fromMe,
  sender: { jid: message.sender.jid }
}

await client.react(reference, '👍')
```

## La cola de envío

Todo lo que se envía pasa por una cola. Si no hay conexión, los mensajes esperan a que vuelva. Si se pierde antes de que WhatsApp confirme un mensaje, o WhatsApp dice que está ocupado, el mensaje se envía otra vez con el mismo identificador, así que quien lo recibe lo ve una sola vez.

```js
import { Client } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const client = new Client({
  store: sqliteStore('bot.db'),
  queue: { rate: { messages: 20, seconds: 60 } }
})
```

| Opción | Por defecto | |
| --- | --- | --- |
| `rate` | Sin límite | Mensajes que pueden salir en un tiempo. Pueden salir juntos, y a partir de ahí se reparten en ese tiempo |
| `concurrency` | `64` | Mensajes que pueden esperar a la vez la respuesta de WhatsApp |
| `capacity` | `10000` | Mensajes que pueden esperar su turno. Con más, `send()` falla con `QUEUE_FULL` |
| `retries` | `5` | Veces que se vuelve a enviar un mensaje |

Cada sesión tiene su propia cola. Dos opciones de `send()` son para ella:

```js
await client.send('5215550000002', 'Tu código es 4821', { priority: 'high' })
await client.send('5215550000003', 'Productos nuevos cada lunes', { priority: 'low' })

await client.send('5215550000002', 'El pedido 1024 va en camino', { idempotencyKey: 'sent-1024' })
```

Con `idempotencyKey`, un mensaje que se envía otra vez con la misma clave en el mismo chat tiene el mismo identificador, también desde otro proceso. Un bot que se reinicia a mitad de una lista puede enviarla entera de nuevo, y nadie recibe nada dos veces.

## Grupos y comunidades

```js
const { jid } = await client.groups.create('Pedido 1024', ['5215550000002'])

for (const { person, error, invite } of await client.groups.add(jid, ['5215550000003'])) {
  if (!error) continue
  console.log(`No se pudo añadir a ${person.phone ?? person.username}: ${error}`, invite?.code)
}

await client.groups.promote(jid, ['5215550000002'])
await client.groups.update(jid, { description: 'Dudas sobre tu pedido', onlyAdminsEdit: true })
console.log(await client.groups.inviteLink(jid))
```

| Método de `client.groups` | |
| --- | --- |
| `get`, `list` | Detalles y miembros de un grupo, o de todos |
| `update` | `subject`, `description`, `onlyAdminsSend`, `onlyAdminsEdit`, `onlyAdminsAdd`, `approveMembers` y `expiresIn` |
| `add`, `remove`, `promote`, `demote` | Devuelven qué pasó con cada persona. Con el error 403, su privacidad no lo permite, e `invite` es una invitación que se le puede enviar |
| `inviteLink`, `revokeInviteLink`, `preview`, `join` | Enlaces para unirse |
| `acceptInvite` | Una invitación que llegó en un mensaje |
| `requests`, `approve`, `reject` | Personas que esperan para entrar |
| `isAdmin` | Si alguien administra el grupo. Sin decir quién, esta cuenta |
| `leave` | |

La imagen se cambia con `client.profile.setPicture(jpeg, group)`. Los cambios que hacen otros llegan como eventos `group`:

```js
client.on('group', async change => {
  if (change.type !== 'added') return
  const mentions = change.members.map(({ jid }) => jid)
  const names = mentions.map(jid => `@${jid.split('@')[0]}`).join(' ')
  await client.send(change.group, { text: `Te damos la bienvenida, ${names}`, mentions })
})
```

Una comunidad es un grupo de grupos. WhatsApp crea el de avisos, y los demás se crean en ella o se le añaden:

```js
const { jid } = await client.communities.create('Vecinos')

await client.groups.create('Jardín', ['5215550000002'], { community: jid })
console.log(await client.communities.groups(jid))
```

## Canales y estados

```js
await client.channels.acceptTerms()
const { jid, link } = await client.channels.create('Novedades', { description: 'Cada lunes' })

await client.send(jid, 'Esta semana también abrimos el domingo')
console.log(`Síguelo en ${link}`)
```

`acceptTerms()` acepta las condiciones de WhatsApp para los canales, que solo hace falta la primera vez.

| Método de `client.channels` | |
| --- | --- |
| `get`, `list` | Por dirección o por enlace, y los que la cuenta sigue o administra |
| `follow`, `unfollow`, `mute`, `unmute` | |
| `posts` | Las últimas publicaciones, de la más antigua a la más nueva |
| `watch` | Pide eventos `channel` con los cambios en las vistas y las reacciones |
| `update`, `delete`, `transfer` | |
| `followers`, `inviteAdmin`, `revokeAdminInvite`, `acceptAdminInvite`, `demote` | |

Un estado se publica durante 24 horas. WhatsApp no sabe quién debe verlo, así que la primera vez hay que decir para quién es. Después va a las mismas personas, si no se dan otras:

```js
await client.statuses.send(
  { text: 'Nuevo horario', background: '#128C7E' },
  { recipients: ['5215550000002', '5215550000003'] }
)
```

## La cuenta

```js
import { readFile } from 'node:fs/promises'

await client.profile.setName('Mi tienda')
await client.profile.setAbout('De lunes a viernes, de 9 a 18')
await client.profile.setPicture(await readFile('avatar.jpg'))

await client.privacy.update({ lastSeen: 'contacts', readReceipts: false })
await client.blocklist.add('5215550000004')

const [result] = await client.contacts.lookup(['5215550000002'])
console.log(result.person ? 'Tiene WhatsApp' : 'No tiene WhatsApp')

await client.presence.typing('5215550000002')
await client.chats.mute(group, 8 * 3600)
```

| Propiedad | |
| --- | --- |
| `profile` | Nombre, texto e imagen de la cuenta, e imágenes de otras personas |
| `privacy` | Quién ve qué, y cuánto duran los mensajes en los chats nuevos |
| `blocklist` | Personas que no pueden escribir ni llamar |
| `contacts` | Qué números tienen WhatsApp, qué muestran las personas y las empresas, y los nombres que les da esta cuenta |
| `presence` | Aparecer en línea, escribiendo o grabando. `subscribe(person)` pide los eventos `presence` de alguien |
| `chats` | Silenciar, fijar, archivar, marcar, vaciar o borrar chats, y destacar mensajes. Se ve en todos los dispositivos de la cuenta |

Las llamadas se pueden rechazar:

```js
client.on('call', async call => {
  if (call.state !== 'ringing') return
  await call.reject()
  await client.send(call.caller.jid, 'Solo contestamos mensajes')
})
```

## Historial

Con la opción `history`, el teléfono envía los chats antiguos al vincular el cliente. Cada uno es un evento:

```js
import { Client } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const client = new Client({ store: sqliteStore('archive.db'), history: 'recent' })

client.on('history', async ({ chat, messages, progress }) => {
  console.log(`${progress} %: ${messages.length} mensajes de ${chat}`)
})
```

El chat siguiente espera a que las funciones que escuchan terminen con este, así que el historial nunca tiene que caber en memoria. Si el proceso se detiene, lo que quedaba llega la próxima vez.

`client.history.before(message, count)` le pide al teléfono los mensajes de un chat anteriores a uno. Pueden ser menos de `count`, y cuando no hay ninguno, ya no quedan más:

```js
let oldest = message
let earlier
while ((earlier = await client.history.before(oldest, 50)).length > 0) {
  console.log(`${earlier.length} mensajes antes de ${oldest.timestamp.toISOString()}`)
  oldest = earlier[0]
}
```

Siempre son de antes de vincular el cliente, porque el teléfono no vuelve a mandar lo que el cliente ya recibió. El teléfono contesta mientras tiene WhatsApp abierto, y si conserva el mensaje que se le da. Si no hay respuesta en un minuto, la llamada falla con `QUERY_TIMEOUT`, y lo que el teléfono mande después llega con el evento `history`.

## Middleware, plugins y comandos

Un middleware se ejecuta con cada `message` antes que las funciones que lo escuchan. Si no llama a `next()`, el mensaje no sigue. `next()` se resuelve cuando ha terminado todo lo que viene después.

```js
client.use(async ({ message }, next) => {
  if (message.fromMe) return
  const startedAt = performance.now()
  await next()
  console.log(`${message.id}: ${(performance.now() - startedAt).toFixed(1)} ms`)
})
```

Un bot que vuelve después de un rato recibe de golpe todo lo que le escribieron mientras no estaba. Con esto solo contesta a lo reciente:

```js
client.use(async ({ message }, next) => {
  const minutes = (Date.now() - message.timestamp.getTime()) / 60_000
  if (minutes < 10) await next()
})
```

`state` pasa datos a los siguientes. En TypeScript, sus propiedades se declaran una vez:

```ts
import type { Client } from 'argotic'

declare module 'argotic' {
  interface ContextState {
    language?: 'en' | 'es'
  }
}

export function detectLanguage(client: Client): void {
  client.use(({ message, state }, next) => {
    state.language = message.sender.phone?.startsWith('52') ? 'es' : 'en'
    return next()
  })
}
```

Un plugin es un nombre y una función que prepara un cliente. `connect()` la espera, y si falla, falla con `PLUGIN_FAILED`:

```js
client.install({
  name: 'read-receipts',
  setup(client) {
    client.on('message', message => message.markRead())
  }
})
```

`CommandRouter` es un middleware que llama a una función por cada comando. Lo que va entre comillas es un solo argumento. Los mensajes con un comando no llegan a las funciones que escuchan `message`, y los demás sí.

```js
import { CommandRouter } from 'argotic'

const router = new CommandRouter(['!', '/'])

router.command(
  'recordar',
  async ({ args: [minutes, text], message }) => {
    setTimeout(() => message.reply(text), Number(minutes) * 60_000)
    await message.reply(`Te lo recuerdo en ${minutes} minutos`)
  },
  { aliases: ['r'], usage: '<minutos> <texto>', description: 'Te avisa después' }
)

router.command('ayuda', ({ message }) => message.reply(router.help()))

client.use(router.middleware)
```

Un comando puede decir dónde funciona y para quién:

```js
import { CommandRouter } from 'argotic'

const router = new CommandRouter({
  prefix: '!',
  async onRefused({ message }, refusal) {
    if (refusal.reason === 'cooldown') await message.reply(`Espera ${refusal.seconds} segundos`)
    if (refusal.reason === 'adminsOnly') await message.reply('Solo para administradores')
  }
})

router.command(
  'sacar',
  ({ client, message }) => client.groups.remove(message.chat, message.mentions),
  { adminsOnly: true, needsAdmin: true, usage: '@persona' }
)
router.command('dado', ({ message }) => message.reply(String(1 + Math.floor(Math.random() * 6))), {
  cooldown: 10
})

client.use(router.middleware)
```

| Opción de un comando | |
| --- | --- |
| `groupsOnly`, `privateOnly` | Solo en grupos, o solo en privado |
| `adminsOnly` | Solo para quienes administran el grupo |
| `needsAdmin` | Solo donde el bot es administrador |
| `allow` | Números que pueden usarlo, o una función que lo decide |
| `cooldown` | Segundos que cada persona espera para repetirlo |
| `aliases`, `usage`, `description` | Otros nombres, y lo que muestra `router.help()` |

Sin `onRefused`, el bot no contesta a quien no puede usar un comando.

## Muchas sesiones

`SessionManager` tiene un cliente por cada sesión, todos en el mismo almacén. No comparten nada más: cada uno tiene su conexión, sus claves y su cola, y lo que falla en uno no afecta a los demás.

```js
import { SessionManager } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const sessions = new SessionManager({
  store: sqliteStore('sessions.db'),
  setup(client) {
    client.on('message', ({ text }) => console.log(`${client.name}: ${text}`))
    client.on('error', error => console.error(client.name, error))
  }
})

await sessions.start()
console.log(`${sessions.size} sesiones`)
```

| Método | |
| --- | --- |
| `start()` | Conecta todas las sesiones del almacén, de 10 en 10 si `concurrency` no dice otra cosa |
| `open(name)` | El cliente de una sesión, que puede ser nueva. Hay que conectarlo |
| `get(name)` | El cliente, si está abierto |
| `close(name)`, `closeAll()` | |

`for (const client of sessions)` los recorre todos.

## Errores

Todos los errores son `ArgoticError`. `code` dice qué pasó, y no cambia entre versiones. `cause` tiene el error original, si lo hay.

```js
import { ArgoticError } from 'argotic'

try {
  await client.send('5215559999999', 'Hola')
} catch (error) {
  if (error instanceof ArgoticError && error.code === 'NOT_ON_WHATSAPP') {
    console.log('Ese número no tiene WhatsApp')
  } else throw error
}
```

| Código | |
| --- | --- |
| `INVALID_ARGUMENT` | Lo que se dio a un método o a una opción no es válido |
| `NOT_PAIRED` | El cliente no está vinculado |
| `PAIRING_FAILED` | Nadie escaneó el código a tiempo, o no se aceptó |
| `CONNECTION_FAILED`, `CONNECTION_TIMEOUT`, `HANDSHAKE_FAILED` | No hubo forma de conectar. Son el motivo de un intento, y el cliente lo intenta de nuevo |
| `CONNECTION_CLOSED` | El cliente está cerrado, no se ha llamado a `connect()`, o se perdió la conexión antes de que WhatsApp confirmara un cambio |
| `LOGGED_OUT` | El teléfono desvinculó este cliente. Su sesión se ha borrado |
| `SESSION_REPLACED` | Otro proceso está usando la misma sesión |
| `BANNED` | WhatsApp no deja conectar a la cuenta. Es un `BannedError`, con `expiresAt` si es temporal |
| `CLIENT_OUTDATED` | WhatsApp no acepta ninguna versión que conozca la librería |
| `NOT_ON_WHATSAPP` | El número no tiene WhatsApp |
| `SEND_FAILED` | WhatsApp rechazó el mensaje, o no se puede enviar |
| `QUEUE_FULL` | Hay demasiados mensajes esperando |
| `QUERY_FAILED` | WhatsApp respondió con un error. Es un `QueryError`, con `status` y, si WhatsApp lo dice, `retryAfterMs` |
| `QUERY_TIMEOUT` | WhatsApp no respondió a tiempo |
| `DECRYPT_FAILED` | No se pudo descifrar un mensaje. Es un `DecryptError`, con `reason` |
| `DECODE_FAILED` | Llegó algo que no se pudo entender |
| `MEDIA_FAILED` | No se pudo enviar o recibir un archivo. Es un `MediaError`, con `reason`: `corrupt`, `expired`, `rejected` o `unreachable` |
| `APP_STATE_FAILED` | No se pudieron sincronizar los ajustes de los chats |
| `PLUGIN_FAILED` | Un plugin falló al instalarse |
| `STORE_FAILED` | Falló el almacén. Mientras dure, no se confirma nada a WhatsApp |

Los errores nunca contienen claves ni el texto de los mensajes.

## Métricas y trazas

`Metrics` cuenta y mide lo que hacen todos los clientes del proceso. Hay que crearlo antes que ellos.

```js
import { Metrics } from 'argotic'

const metrics = new Metrics()

setInterval(() => {
  const { processing, sending, sessions } = metrics.snapshot()
  console.log(Object.keys(sessions).length, processing.p99, sending.p99)
}, 60_000).unref()
```

`snapshot()` tiene los mensajes que cada sesión ha recibido, enviado y no ha podido enviar, sus reconexiones y sus errores, y cuánto se tarda en procesar un mensaje, en enviarlo y en recibir una respuesta de WhatsApp. `toPrometheus()` devuelve lo mismo como texto para Prometheus.

Para cualquier otra cosa, la librería publica lo que hace en `node:diagnostics_channel`. Mientras nadie escucha, no mide nada.

| Canal | |
| --- | --- |
| `argotic.event` | Cada evento, antes de que llegue a quien lo escucha (`EventTrace`) |
| `argotic.stanza` | Cada cosa recibida, y cuánto se tardó en procesarla (`StanzaTrace`) |
| `argotic.send` | Canal de trazas con cada mensaje que se envía (`SendTrace`) |
| `argotic.query` | Canal de trazas con cada pregunta a WhatsApp (`QueryTrace`) |

```ts
import { subscribe } from 'node:diagnostics_channel'
import type { StanzaTrace } from 'argotic'

subscribe('argotic.stanza', trace => {
  const { durationMs, session, tag } = trace as StanzaTrace
  if (durationMs > 50) console.warn(`${session} tardó ${durationMs} ms en un <${tag}>`)
})
```

## Pruebas

`MockServer` es un WhatsApp que vive dentro del proceso. El cliente se conecta a él con la opción `server`, y hace lo mismo que con el real: handshake, cifrado, acuses de recibo y reintentos.

```js
import { Client, memoryStore } from 'argotic'
import { MockServer } from 'argotic/testing'

const server = await MockServer.start()
const shop = server.phone('5215550000001', { name: 'Mi tienda' })
const ana = server.phone('5215550000002', { name: 'Ana' })

const client = new Client({ store: memoryStore(), server })
client.once('qr', ({ text }) => shop.scan(text))
await client.connect()

const family = server.group('Familia', [ana, shop])
client.on('message', message => message.react('👍'))
await ana.send(family, 'Hola')
console.log((await ana.next('reaction')).emoji)

server.disconnectAll()
await client.send('5215550000002', 'Se perdió la conexión, y aquí estoy')
console.log((await ana.next('message')).text)

await client.close()
await server.stop()
```

| | |
| --- | --- |
| `server.phone(number, { name, username })` | Una persona con un teléfono. La primera vez se crea. Con nombre de usuario, los demás no ven el número |
| `phone.scan(qr)`, `phone.enterCode(code)`, `phone.unlinkDevices()` | Lo que se hace en *Dispositivos vinculados* |
| `phone.send(chat, content)` | Con los mismos contenidos que `client.send`. También `react`, `edit`, `delete`, `vote`, `answerEvent`, `markRead` y `call` |
| `phone.next(event)` | El siguiente `message`, `reaction`, `receipt`… que recibe el teléfono. Los que ya han llegado también cuentan |
| `phone.presence`, `phone.chats`, `phone.contacts` | Lo mismo que en el cliente |
| `server.group(subject, members)` | Un grupo, cuyo primer miembro es el dueño. Tiene `add`, `remove`, `promote`, `rename`… |
| `server.channel(name, owner)` | Un canal |
| `server.disconnectAll()` | Corta todas las conexiones, como si la red fallara un momento |
| `server.expireFiles()` | Borra los archivos, como hace WhatsApp pasadas unas semanas |

## Venir desde Baileys

`importBaileysSession` copia una sesión vinculada con Baileys. Recibe el `state` que da cualquier almacén de Baileys, así que también sirve con uno propio.

```js
import { importBaileysSession } from 'argotic/migrate/baileys'
import { sqliteStore } from 'argotic/store/sqlite'
import { useMultiFileAuthState } from 'baileys'

const { state } = await useMultiFileAuthState('auth_info_baileys')
await importBaileysSession(state, { store: sqliteStore('bot.db'), session: 'main' })
```

Hay que detener antes Baileys, que no debe volver a usar la sesión. Las conversaciones no se copian, porque cada lado las empieza de nuevo por sí solo: el primer mensaje de cada contacto puede llegar un momento más tarde, mientras su teléfono lo envía otra vez.

## Lo que no tiene método

`client.query` envía cualquier pregunta a WhatsApp y devuelve su respuesta. `node`, `childrenOf`, `findChild`, `bytesOf` y `textOf` ayudan a escribir la primera y a leer la segunda.

```js
import { childrenOf } from 'argotic'

const answer = await client.query({ xmlns: 'blocklist', type: 'get' })
console.log(childrenOf(childrenOf(answer)[0]).map(({ attrs }) => attrs.jid))
```

`message.raw` es el mensaje del protocolo, y `{ raw }` envía uno.

## Qué falta

- **Cifrado**: las versiones poscuánticas de la conexión y de los chats.
- **Mensajes**: listas de difusión, mensajes programados y los de los asistentes de Meta, que se cifran de otra forma. Los cambios en una encuesta ya enviada. La prueba con la que WhatsApp comprueba un mensaje que alguien denuncia.
- **Archivos**: La duración de los archivos AAC, AMR, FLAC y WebM no se conoce, así que hay que darla en `seconds`.
- **Grupos**: un estado publicado en un grupo llega como un mensaje más del grupo. No se puede cambiar la imagen de una comunidad.
- **Cuenta**: elegir un nombre de usuario o encontrar a alguien por el suyo. Las etiquetas de las cuentas de empresa y la vinculación con passkey.
- **Historial**: estados, llamadas, antiguos miembros de un grupo, y las reacciones y los votos que tenían los mensajes antiguos.
- **Llamadas**: solo se pueden rechazar.
