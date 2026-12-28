# Arquitectura

*Argotic · Developed By Soblend Development Studio*

Para quien va a cambiar la librería. Las cifras de otras librerías y las medidas sueltas proceden de [research.md](research.md); las comparativas, de [benchmarks.md](benchmarks.md).

## Principios

1. **La ruta caliente es síncrona.** Desde que llega un bloque del socket hasta que se emite el evento no hay ningún `await`, siempre que la sesión Signal esté en caché.
2. **Nada crece sin límite.** Toda estructura que dependa del tráfico tiene un máximo de entradas.
3. **El estado se confirma antes de que el exterior lo sepa.** Un mensaje no se escribe en el socket, ni se confirma uno recibido, hasta que el estado Signal resultante está guardado.
4. **Los límites validan, el interior confía.** Se comprueban los datos que vienen de la red, del almacén y de la aplicación. Las funciones internas no repiten la comprobación.

## Módulos

Cada capa solo conoce a las que tiene debajo.

```text
src/
  client/       API pública: cliente, eventos, middleware, plugins, comandos, cola de envío, multisesión
  account/      perfil, privacidad, bloqueos, presencia, contactos, ajustes de chats, llamadas
  groups/       grupos y comunidades, y quién está en cada uno
  channels/     canales
  history/      conversaciones anteriores a la vinculación
  app-state/    ajustes que comparten los dispositivos de la cuenta
  messages/     construir, cifrar, descifrar y reintentar mensajes; recibos
  media/        cifrado en streaming, subida, descarga y lectura de formatos
  converter/    stickers, miniaturas y notas de voz, con sharp y FFmpeg
  session/      vinculación, login, consultas, keepalive, prekeys, dispositivos, reconexión
  signal/       X3DH, Double Ratchet, sender keys
  transport/    WebSocket, framing, Noise, proxies y el HTTP de los archivos
  binary/       códec de nodos y JID
  proto/        códec protobuf y esquema de WhatsApp
  crypto/       envoltorio de node:crypto, conversión de claves, XEdDSA
  store/        contrato de almacenamiento, memoria, SQLite, PostgreSQL y Redis
  telemetry/    métricas y trazas
  qr/           generador de códigos QR
  migrate/      importar una sesión de Baileys
  testing/      servidor simulado
```

`client/features.ts` construye todo lo que sabe hacer una cuenta sobre una `Session`. Los módulos de mensajes no conocen `Session`, sino una interfaz más estrecha, `Link`, que también cumplen los teléfonos del servidor simulado. Así el simulador usa el mismo cifrado que la librería sin tener una conexión.

## Flujo de entrada

```text
socket (onread, buffer compartido)
  → WebSocket: cabecera y fragmentos
  → framing: 3 bytes de longitud
  → Noise: AES-GCM, produce un buffer propio
  → códec binario: nodo con vistas sobre ese buffer
  → cola de stanzas: carga lo que falte
  → Signal: clave de mensaje, MAC, AES-CBC
  → protobuf → mensaje tipado → middleware → evento
  → confirmar estado → ack y recibo en una sola escritura
```

Cada tipo de stanza tiene un `StanzaHandler` con dos pasos. `prepare` dice qué registros hacen falta y devuelve `undefined` si ya están en memoria; `process` trabaja con ellos sin esperar a nadie. Si `prepare` devuelve una promesa, la stanza y las que llegan detrás esperan en orden, y al reanudar se piden de una vez los registros de todas. Con 512 en espera se pausa la lectura del socket.

Los eventos se emiten antes de confirmar el estado y el ack se envía después. Si el proceso cae entre medias, el servidor vuelve a entregar el mensaje y el estado guardado todavía puede descifrarlo: la entrega es *al menos una vez*. Un mensaje repetido con el mismo identificador y autor se anuncia una sola vez mientras el proceso siga vivo.

Un listener que falla no afecta a los demás ni al ack: su error llega al evento `error`.

Cuando llega la respuesta a algo que el programa espera, la cola cede una vuelta del bucle de eventos antes de seguir. Si no, la reacción que viene en la misma lectura que el ack de un mensaje se anunciaría antes de que `send()` devolviera su identificador, y el bot no sabría a qué mensaje se refiere.

## Flujo de salida

```text
send()
  → esperar a que haya conexión
  → subir el archivo, si lo hay y no se había subido
  → contenido → protobuf, una sola vez
  → cola (prioridad, ritmo, reintentos)
  → turno del chat
  → dispositivos del destinatario y propios (caché, o consulta usync)
  → sesión de cada dispositivo (caché, almacén o descarga de prekeys)
  → cifrado
  → confirmar estado
  → nodo → Noise → un solo buffer → socket
  → esperar el ack del servidor
  → en un chat privado, copias para los dispositivos que faltaban
```

Un mensaje se cifra cuando sale, no cuando entra en la cola, así que uno que espera no retiene claves. Los de un mismo chat salen en el orden en que se enviaron.

## Decisiones

### ESM y Node.js 22.13 como mínimo

A partir de esa versión `require()` carga módulos ESM sin aviso y `node:sqlite` funciona sin opción. Un solo formato evita publicar el paquete dos veces y el riesgo de tener dos copias de la librería en un proceso.

### Sin dependencias en runtime

`pg`, `ioredis` y `better-sqlite3` son peer dependencies opcionales. Las dos primeras solo se cargan cuando el almacén recibe una URL; los tres almacenes aceptan también una conexión ya creada. SQLite abre las rutas con `node:sqlite`.

### Primitivas de `node:crypto`

AES, SHA-256, HMAC, HKDF y X25519 son siempre las de Node.js, en su forma síncrona. Componer HMAC y HKDF sobre `crypto.hash` bajaría cada HKDF de unos 13 a 5 µs, y HKDF es el 14 % del procesador con carga; pero supondría reescribir primitivas ya auditadas.

### Claves de firma a partir de una semilla Ed25519

XEdDSA firma con claves X25519, y Node.js no lo ofrece. Pero una clave privada Ed25519 *es* un escalar X25519 válido: `clamp(SHA-512(semilla))`. Argotic genera sus claves de identidad y de grupo como semillas Ed25519 y firma con la función nativa. Se eligen semillas cuya clave pública tiene signo 0, con lo que la firma cumple la especificación XEdDSA y también la variante de libsignal que lleva el signo en la firma.

Las claves importadas de Baileys no tienen semilla. Para ellas existe una implementación de XEdDSA en TypeScript, más lenta y no constante en tiempo, que solo se usa en ese caso.

### Trinquete diferido

Al recibir una clave nueva se calcula solo la cadena de recepción. La clave propia siguiente se genera al enviar. El estado `sending: undefined` representa esa espera y se guarda como tal.

Generar un par X25519 cuesta unos 45 µs, y una respuesta necesita uno. Hay ocho preparados para todo el proceso, que se reponen de uno en uno cuando el bucle de eventos queda libre.

### Sin mutex

Una operación Signal se ejecuta entera en una vuelta del bucle de eventos, así que dos no pueden solaparse. Lo único asíncrono es cargar y guardar. Cargar pasa por la cola de stanzas y por el turno de cada chat; guardar, por el diario.

### Estado mutable, confirmado al verificar

El descifrado calcula primero y modifica la sesión solo si el MAC es correcto. No hace falta copiar la sesión para poder deshacer.

### Almacén de claves y valores

El contrato son seis operaciones: `get`, `list`, `commit`, `clear`, `sessions` y `close`. `commit` es atómico, y todas pueden responder sin promesa, lo que ahorra una vuelta del bucle en memoria y SQLite. Las capas superiores deciden qué se guarda; un backend solo ve bytes y no conoce el protocolo.

Encima hay dos piezas comunes a todos los backends:

- `Journal` agrupa las escrituras de una sesión. Solo hay un `commit` en marcha y lo que se escribe mientras tanto viaja en el siguiente, de modo que un registro no puede quedar pisado por una versión anterior. Un `commit` fallido se repite cada vez más tarde, hasta 30 segundos, con un evento `error` con código `STORE_FAILED`. Al cerrar la sesión deja de tocar el almacén: lo que aún esté acabando, como el historial, espera en memoria a que se abra otra vez. Así la aplicación puede cerrar su base de datos en cuanto termina `close()`.
- `Records` guarda en memoria los registros usados hace menos, y también recuerda cuáles no existen. Solo reordena cuando está medio lleno: antes no va a expulsar a nadie.

Las credenciales se guardan al completar la vinculación. Un QR que nadie escaneó no deja rastro, y `sessions()` solo devuelve sesiones que pueden conectar.

### Protobuf interpretado

El esquema se genera desde `proto/WAProto.proto` como texto compacto. Cada tipo se compila la primera vez que se usa. Los mensajes de Signal y de Noise, que son pequeños y fijos, tienen su propio lector. El historial, que puede ocupar cientos de megabytes, se lee campo a campo mientras se descomprime.

### Objetos cuyas claves vienen de fuera

Los atributos de un nodo o los campos de un mensaje llegan con sus claves, y el objeto se construye añadiéndolas una a una. Si nace de `{}`, V8 apunta cada forma nueva en una tabla que comparte todo el proceso y que admite unas 1 500. Cuando se llena, cada clave añadida cuesta unas veinte veces más, y la puede llenar cualquier otra librería: Argotic pasaba de 2,0 a 8,1 µs por nodo en un proceso donde ya no quedaba sitio.

`plainObject` da a estos objetos un constructor propio, que tiene su propia tabla. Fuera no se nota: su prototipo es `Object.prototype`, como el de cualquier objeto literal.

### WebSocket propio

El handshake se escribe sobre `net` o `tls`. La lectura usa `onread` con un buffer de 64 KB común al proceso; solo se copia lo que queda de una trama incompleta.

`TurnWriter` junta lo que se escribe en una vuelta del bucle de eventos, como el recibo de un mensaje y su respuesta, en una sola llamada al sistema. En Windows cada llamada cuesta más que cifrar un mensaje.

### Ruta hacia el centro de datos de la cuenta

Al entrar, WhatsApp manda en `edge_routing` unos bytes que dicen dónde vive la cuenta. La sesión los guarda y los repite al principio de la siguiente conexión, que así no da un rodeo en cada mensaje. La primera vez que una cuenta entra no la tiene: espera hasta un segundo a que llegue, antes de decir que está activa, y vuelve a entrar por ella. Tarda menos de un segundo y pasa una sola vez. Si una conexión con ruta falla, el siguiente intento va sin ella y el otro la vuelve a probar.

Medido el 24-12-2026 con una cuenta real, alternando seis conexiones de cada clase: la mejor ida y vuelta de cada una fue de 247 ms de media sin ruta y de 200 ms con ella. Un viaje TCP a `web.whatsapp.com` tardaba unos 92 ms.

### Viajes del primer mensaje

Cada dispositivo recibe su propia copia cifrada, y para eso hay que saber cuáles tiene cada persona y tener sus claves. Son dos consultas, y cada una es un viaje. Antes de enviar solo se espera por lo imprescindible:

- **A quien ya ha escrito, nada.** Con su teléfono ya hay una sesión y el mensaje sale para él. Los demás dispositivos, suyos y de la cuenta, reciben la copia después, con el mismo identificador y `device_fanout="false"`. `LateCopies` mantiene el orden: un dispositivo al que le falta un mensaje no recibe antes el siguiente.
- **A quien nunca ha escrito, su lista y sus claves.** Se piden a la vez si se conoce su LID, porque todo el mundo tiene al menos un teléfono. Con solo el número van una detrás de otra: WhatsApp responde `400` a quien pide claves por número.
- **A un grupo, las de todos.** El servidor reparte el mensaje también a los dispositivos que no tienen la clave, y en ellos se vería «Esperando este mensaje» hasta que la pidieran.

Las listas de dispositivos se dan por buenas 30 días. Cuando el servidor cuenta otros, el ack trae su `phash`: en un chat privado se completa ese mismo mensaje, y en un grupo se actualizan los miembros, las listas y las claves sin que nadie espere, para el siguiente. Los dispositivos de la propia cuenta se piden al conectar, y `prepare()` hace lo mismo con quien se le diga.

En un grupo hay que saber además quién está. Esa lista se guarda, con sus administradores, y los cambios que ocurren con el cliente apagado llegan al volver. Cuando WhatsApp dice que pudo perderse alguno (`dirty` de `groups`), cambia un número de época y todas las listas guardadas dejan de valer.

### Convertir archivos fuera del núcleo

Hacer un sticker o una miniatura exige decodificar imágenes, y eso no se puede hacer bien sin código nativo. La librería define la interfaz `Converter` y trae una implementación con `sharp` en `argotic/converter`, que solo carga quien la importa. Una imagen quieta se decodifica una sola vez: el recorte y los intentos con menos calidad trabajan sobre los mismos píxeles. FFmpeg es un programa aparte y recibe únicamente archivos cuyo formato se reconoce por sus primeros bytes: una lista de reproducción es un texto que puede nombrar archivos del disco o direcciones de internet.

### Noise IK al reconectar

La primera conexión usa el patrón XX. Una vez vinculada, la sesión recuerda la clave estática del servidor y las siguientes usan IK, que ahorra una ida y vuelta. Si el servidor ha cambiado de clave responde con XXfallback y el handshake continúa desde ahí. Tras cualquier intento fallido se vuelve a XX.

### Conexión y reconexión

`Session` tiene lo que sobrevive a una conexión: credenciales, claves, caché y política de reconexión. `Stream` es una conexión concreta: responde a los pings, relaciona consultas con respuestas y pide lo pendiente en lotes de 100. Cuando un `Stream` termina, su veredicto dice qué hacer:

| Motivo | Qué ocurre |
| --- | --- |
| Red caída, error 5xx | Reintento entre 0,5 y 60 s, exponencial y con aleatoriedad completa |
| Reinicio pedido por el servidor (515) | Reconexión inmediata |
| Versión antigua (405) | Se averigua la que sirve WhatsApp Web y se reconecta, una vez |
| Desvinculado desde el teléfono (401, 516) | `LOGGED_OUT` y se borra la sesión |
| Sustituida por otra conexión | `SESSION_REPLACED`, sin reintento |
| Cuenta bloqueada (402, 403, 406) | `BANNED`, sin borrar nada |

Una consulta que se quedó sin respuesta se hace otra vez en la conexión siguiente si solo lee. Las que cambian algo se rechazan con `CONNECTION_CLOSED`, porque no hay forma de saber si llegaron a hacerse. La excepción es la que pide permiso para subir archivos: es un `set`, pero hacerla dos veces no hace daño.

Cualquier dato recibido demuestra que la conexión sigue viva. Cada 20–30 segundos se envía un ping, y si no llega nada antes del siguiente se da por perdida.

### Personas con dos identificadores

WhatsApp está pasando de identificar por número de teléfono a hacerlo por LID. `AddressBook` recuerda la pareja en cuanto la ve. Hacia fuera, `jid` es el número si se conoce, porque es lo que la aplicación guarda; hacia dentro, las sesiones Signal se guardan por LID, porque es lo que usan los demás dispositivos. Una sesión creada solo con el número se mueve al LID cuando aparece.

Quien tiene nombre de usuario puede ocultar su número. WhatsApp pone entonces ese nombre en cada mensaje y lo exige para meter a la persona en un grupo: el LID solo no basta. `AddressBook` lo aprende como todo lo demás, y si hace falta y no se ha visto, `identify` lo pregunta. Está en una colección aparte de la pareja de número y LID, porque llegan por separado: en un mismo registro, guardar uno sin haber leído antes el otro lo borraría.

### Mensajes que no se pueden leer

Si un mensaje no se descifra se pide otra copia, hasta cinco veces, y después se pide al teléfono de la cuenta. En la otra dirección, los últimos 256 mensajes enviados se guardan ya codificados para poder responder a quien pida uno, también después de reiniciar. Solo se responde a personas que estaban en el chat.

### Cola de envío

`SendQueue` decide cuándo sale cada mensaje: prioridad, ritmo por sesión, envíos simultáneos y reintentos. Se reintenta lo que puede mejorar con el tiempo (sin conexión, 429, 5xx) y siempre con el mismo identificador, de modo que el servidor descarta el duplicado si el primero sí llegó. Una `idempotencyKey` produce un identificador determinista por la misma razón.

Al cerrar, lo que espera se rechaza con `CONNECTION_CLOSED` y lo que ya salió tiene hasta cinco segundos para recibir su ack, y otros cinco para llegar a los dispositivos que faltaban.

### Archivos

La dirección de subida incluye el hash del archivo cifrado, así que hay que cifrarlo entero antes de enviar el primer byte. Si el origen se puede leer otra vez (una ruta, un buffer), se cifra de nuevo mientras se envía, que cuesta menos que guardarlo. Si es un stream de un solo uso, el resultado se guarda: hasta 4 MB en memoria y después en un archivo temporal.

Se trabaja en trozos de 256 KB para no ocupar el bucle de eventos más de un milisegundo. Las descargas se reanudan donde quedaron.

`Uploads` recuerda lo subido durante dos días, que es lo que hace WhatsApp Web, junto con su miniatura. Un archivo se reconoce por su contenido, o por su tamaño y su fecha si es una ruta, y por todo lo que cambia el resultado: el tipo, el nombre o la forma de un sticker. Los envíos simultáneos comparten la subida. Lo que solo se puede leer una vez se lee antes de decidir, hasta 4 MB, o 32 en las imágenes, que de todos modos hacen falta para la miniatura.

El permiso para subir se pide al conectar. Tiene dos plazos: a los cinco minutos (`ttl`) puede haber servidores mejores, y se renueva mientras se sigue usando el que hay; a las seis horas (`auth_ttl`) deja de valer. Las conexiones con esos servidores se conservan 60 segundos sin uso, porque ellos las cierran a los 70.

Una cadena de texto nunca es un origen válido. Si lo fuera, un bot que reenviara lo que le escriben podría acabar enviando `/etc/passwd`. Hay que pedirlo con `{ path }` o `{ url }`.

### Ajustes compartidos

Contactos, chats silenciados o mensajes destacados viajan por el app state: colecciones cifradas con una firma acumulada (LTHash) que demuestra que no falta ni sobra nada. La librería no guarda los valores, solo la firma de cada uno, agrupadas en 64 registros por colección: una cuenta puede tener miles de contactos. Si las cuentas no cuadran se descarga la colección entera una vez. El teléfono comparte las claves un instante después de vincular, cuando el cliente ya se puede usar: un cambio que se pide antes las espera hasta 20 segundos.

### Historial

La notificación se guarda antes de confirmarla, porque el servidor no la repite. Después se procesa en trozos de 4 ms, y el siguiente chat no se lee hasta que la aplicación termina con el anterior.

### Métricas y trazas

Usan `node:diagnostics_channel`. Sin suscriptores, el coste es comprobar una propiedad. Los canales son `argotic.event`, `argotic.stanza`, `argotic.send` y `argotic.query`.

### Memoria

- Una sesión Signal en caché solo conserva su forma serializada, unos cientos de bytes, y se interpreta al usarla. El almacén necesita esa forma después de cada mensaje de todos modos.
- Un `Buffer` pequeño de Node.js es un trozo de un bloque de 8 KB. Guardarlo mucho tiempo retiene el bloque entero, así que lo que vive largo se copia a memoria propia (`ownCopy`).
- Los objetos clave de OpenSSL ocupan más que los 32 bytes que representan. Solo los de los últimos 1 024 trinquetes del proceso se conservan; el resto se recrean cuando hacen falta.
- Las listas de dispositivos, los mensajes para reintento y los ajustes se guardan en memoria serializados o no se guardan.

## Límites

| Estructura | Máximo por sesión |
| --- | ---: |
| Sesiones Signal en caché | 1 024 |
| Sender keys ajenas y propias en caché | 512 y 256 |
| Claves de mensaje saltadas | 2 000 por cadena |
| Cadenas de recepción y estados archivados | 5 y 10 por conversación |
| Listas de dispositivos | 1 024 personas |
| Parejas de número y LID | 4 096 |
| Nombres de usuario | 4 096 |
| Miembros de grupos | 256 grupos |
| Temporizadores de mensajes temporales | 1 024 chats |
| Mensajes enviados, por si hay que repetirlos | 256 |
| Identificadores recientes, para no anunciar dos veces | 1 024 |
| Claves de idempotencia | 256 |
| Archivos subidos que se recuerdan | 128 |
| Stanzas por procesar | se pausa el socket con 512 |
| Mensajes en la cola de envío | 10 000, configurable |

## Errores

Todos extienden `ArgoticError`, con `code` (unión de literales), `message` y `cause`. Los que tienen algo más que decir añaden campos: `QueryError.status` y `retryAfterMs`, `BannedError.expiresAt`, `DecryptError.reason`, `MediaError.reason`. Nunca incluyen claves ni contenido de mensajes.

## Pruebas

- **Vectores publicados** para primitivas, XEdDSA y códigos QR; vectores propios contrastados con las librerías de referencia para los códecs.
- **Integración** contra el servidor simulado, que implementa la otra mitad del protocolo: handshake, vinculación, prekeys, contactos con su propio estado Signal, grupos, canales, ajustes y multimedia.
- **Interoperabilidad.** Baileys, sin modificar, vincula y conversa con ese mismo servidor en `bench/`. Si una implementación ajena completa el handshake y descifra los mensajes, el servidor no está validando solo nuestros propios errores.
- **Límites.** `test/client/limits.test.ts` recorre todo lo que una sesión tiene en memoria antes y después de conocer a gente nueva. Solo pueden crecer `BoundedMap` y `Records`, que tienen un máximo.
- **Documentación.** `test/docs` comprueba los tipos de cada ejemplo del README y de las guías, y los ejecuta contra el servidor simulado.
- **WhatsApp real.** `ARGOTIC_TEST_WHATSAPP=1 npm test` añade las pruebas que conectan con `web.whatsapp.com` hasta el QR, sin cuenta.
