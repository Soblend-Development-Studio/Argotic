# Investigación previa

*Argotic · Developed By Soblend Development Studio*

Este documento recoge lo que se estudió antes de diseñar Argotic. Cada dato lleva una marca:

- **[M]** medido por nosotros, en la máquina descrita abajo.
- **[L]** leído en código, documentación o issues; se cita la fuente y no se ha comprobado su cifra.

Máquina de las mediciones: AMD Ryzen 5 7520U (4 núcleos, 8 hilos), 16 GB de RAM, Windows 11 Pro 26300, Node.js 22.23.2 con OpenSSL 3.5.7. Diciembre de 2026.

## 1. Fuentes estudiadas

| Fuente | Versión | Licencia |
| --- | --- | --- |
| [zapo](https://github.com/vinikjkkj/zapo) | 1.14.0, commit `cdd1464f` | MIT |
| [Baileys](https://github.com/WhiskeySockets/Baileys) | 7.3.0, commit `8409fdc0` | MIT |
| [whatsmeow](https://github.com/tulir/whatsmeow) | commit `64f7de68` | MPL-2.0 |
| [Double Ratchet](https://signal.org/docs/specifications/doubleratchet/), [X3DH](https://signal.org/docs/specifications/x3dh/), [XEdDSA](https://signal.org/docs/specifications/xeddsa/) | especificaciones de Signal | dominio público |
| [Noise](https://noiseprotocol.org/noise.html) | revisión 34 | dominio público |
| RFC 6455, 7748, 8032, 5869 | WebSocket, X25519, Ed25519, HKDF | IETF |
| [Documentación de Node.js 22](https://nodejs.org/docs/latest-v22.x/api/) | `crypto`, `net`, `buffer`, `sqlite` | MIT |

El código de las tres librerías se leyó para entender el protocolo y sus decisiones. No se copió ni se tradujo. Lo que sí se reutiliza son datos del protocolo (diccionario de tokens y esquema protobuf), tomados de fuentes MIT y acreditados en `THIRD_PARTY_NOTICES.md`.

## 2. Qué hace cada librería

### zapo

- **Criptografía simétrica síncrona, curva asíncrona [L].** AES, HMAC y HKDF se ejecutan en el hilo principal; X25519 va al pool de libuv (`src/crypto/core/primitives.ts`, `src/crypto/curves/X25519.ts`). Su guía interna afirma que el salto al pool cuesta más que las primitivas simétricas (`AGENTS.md`).
- **Copias en el cifrado [L].** Concatena `update`, `final` y la etiqueta en un buffer nuevo, y el códec de frames vuelve a copiar el resultado para anteponer los 3 bytes de longitud (`primitives.ts`, `src/transport/noise/WaFrameCodec.ts`).
- **Estado Signal inmutable [L].** Cada mensaje crea una copia de la sesión (`src/signal/session/SignalRatchet.ts`). Un paso de trinquete espera dos ECDH y una generación de claves.
- **Inflate siempre asíncrono [L]** (`src/transport/binary/decoder.ts`).
- **Muchos `await` por mensaje [L].** La ruta de envío encadena más de diez esperas entre metadatos, sesión, dispositivos y cifrado (`src/client/coordinators/WaMessageDispatchCoordinator.ts`).
- **Almacenes con límite [L].** Las tiendas en memoria tienen topes por sesión: 8 192 sesiones Signal, 4 096 prekeys (`src/store/memory/`). Con una base de datos hay que configurar once dominios por separado ([multi-session](https://zapo.to/en/guides/multi-session.md)).
- **Sin reconexión automática [L].** Es una decisión deliberada: la política queda para la aplicación ([reconnection](https://zapo.to/en/guides/reconnection.md)).
- **Benchmarks propios [L].** Son micropruebas (`bench/`) y un perfilador de mensajería contra su servidor falso (`packages/fake-server/bench/`). No hemos encontrado una comparación de extremo a extremo con otras librerías.

### Baileys

- **Núcleo Rust compilado a WASM [L]** (`baileys-core`) para el códec binario, Noise, Signal y app state, detrás de una API asíncrona sobre el almacén: bloquear filas, leer, ejecutar y confirmar.
- **`ws` como transporte [L]**, un `Mutex` por lote de frames y mutex por chat para mensajes, recibos y notificaciones (`src/Socket/chats.ts`).
- **Eventos agrupados [L].** `event-buffer.ts` junta cambios para emitirlos por lotes, a costa de trabajo por mensaje.
- **Diez dependencias en runtime [L]** (`npm view baileys dependencies`).
- **Estado de autenticación [L].** El adaptador por archivos está obsoleto y se recomienda SQLite (`use-multi-file-auth-state.ts`).

### whatsmeow

- **Referencia de comportamiento [L].** Es la implementación más completa de los casos límite: migración de PN a LID, reintentos, lotes offline y códigos de rechazo.
- **Caché de reintentos de 256 mensajes y recreación de sesión como máximo cada hora [L]** (`retry.go`).
- **Multimedia [L].** Dispone de subida en streaming con archivo temporal, porque el servidor necesita el hash del contenido cifrado en la URL (`upload.go`).

## 3. Coste de partida de las referencias

Importar el paquete en un proceso limpio, cinco repeticiones, mediana **[M]**:

| Paquete | Import | Heap añadido | RSS añadido | Tamaño instalado |
| --- | ---: | ---: | ---: | ---: |
| `zapo-js` 1.14.0 | 615 ms | 24,4 MB | 51,9 MB | 13,7 MB |
| `baileys` 7.3.0 | 556 ms | 23,7 MB | 53,5 MB | 47 MB junto con zapo-js y todas las dependencias |

La causa principal es visible en los archivos: los protobuf de WhatsApp compilados a código estático ocupan 6,6 MB de JavaScript en Baileys y 2,7 MB en zapo **[M]**. Todo eso se analiza al arrancar aunque la aplicación solo use una decena de mensajes.

## 4. Coste real de las operaciones en Node.js

Mejor de cinco a siete series, tras calentamiento **[M]**.

### Primitivas

| Operación | Coste |
| --- | ---: |
| `crypto.hash('sha256', 120 B)` con salida `Buffer` | 1,39 µs |
| `crypto.hash('sha256', 120 B)` con salida `latin1` escrita en un buffer propio | 0,60 µs |
| `createHash().update().digest()` | 2,22 µs |
| `createHmac().digest()` | 3,07 µs |
| `createHmac().digest('latin1')` | 2,32 µs |
| `hkdfSync`, 80 bytes | 14,0 µs |
| AES-256-GCM, cifrar o descifrar 120 B | 4,7 – 5,3 µs |
| AES-256-CBC, cifrar o descifrar 128 B | 4,7 – 5,0 µs |
| X25519 `diffieHellman` síncrono con claves importadas | 32,1 µs |
| X25519 generar par, síncrono | 39,7 µs |
| X25519 generar par, asíncrono | 70,8 µs |
| Importar clave pública X25519, JWK / DER | 5,2 µs / 13,7 µs |
| Importar clave privada X25519, JWK / DER | 37,4 µs / 46,5 µs |
| Firmar / verificar Ed25519 nativo | 36,2 µs / 97,2 µs |
| Inversión modular en curva 25519, `BigInt`, Euclides / exponenciación | 50 µs / 322 µs |

Conclusiones:

1. En entradas pequeñas manda el paso de JavaScript a C++, no el algoritmo. Pedir la salida como `latin1` evita crear un `ArrayBuffer` y reduce el coste a menos de la mitad.
2. X25519 síncrono es más barato que el viaje al pool. Además, la forma asíncrona de `diffieHellman` no existe en Node.js 22: la llamada con callback no responde.
3. `hkdfSync` cuesta más que los cuatro HMAC que contiene.
4. JWK es la vía más rápida para importar claves.

### Memoria, cadenas y saltos asíncronos

| Operación | Coste |
| --- | ---: |
| `Buffer.allocUnsafe(300)`, del pool | 96 ns |
| `new Uint8Array(300)` | 544 ns |
| `Buffer.concat` de 3 partes / `set` en un buffer ya reservado | 171 ns / 54 ns |
| Decodificar 30 bytes: `utf8Slice` / `TextDecoder` / bucle JS | 106 / 124 / 263 ns |
| Escribir 30 caracteres: `latin1Write` / `utf8Write` / `encodeInto` | 12 / 29 / 117 ns |
| Copiar un objeto de 16 campos / modificar un campo | 40 ns / 12 ns |
| `inflateSync` 400 B / 42 KB | 4,2 µs / 38,8 µs |
| `inflate` asíncrono 400 B / 42 KB | 47,2 µs / 132 µs |
| Ida y vuelta a un worker, 200 B | 25,3 µs |
| Llamada mínima a WASM | 35 ns |
| `await` de una función asíncrona | 89 – 191 ns |
| `setImmediate` | 2,2 µs |

Conclusiones:

1. Un worker cuesta casi lo mismo que descifrar el mensaje entero. No compensa para mensajes sueltos; el paralelismo útil es repartir sesiones entre procesos.
2. Un `await` es barato por sí solo. Lo caro es que otro trabajo se cuele entre medias, porque eso alarga la cola de latencia.
3. Descomprimir de forma síncrona es once veces más rápido en stanzas pequeñas y sigue ganando a 42 KB.

### Lectura del socket

La opción `onread` de `net.connect` entrega los datos en un buffer que aporta la aplicación ([net.md](https://nodejs.org/docs/latest-v22.x/api/net.html)) **[L]**. Comprobamos que también funciona sobre `tls.connect` y que no se emite el evento `data` **[M]**. Como el descifrado de Noise copia los datos a otro buffer dentro del mismo callback, todas las sesiones de un proceso pueden compartir un único buffer de lectura.

### Formas de objetos

V8 asigna una forma a cada objeto y la usa para cachear accesos; crear objetos con los mismos campos en el mismo orden mantiene esos accesos rápidos ([Shapes and Inline Caches](https://mathiasbynens.be/notes/shapes-ics), [Fast properties](https://v8.dev/blog/fast-properties)) **[L]**. Se aplica a los nodos binarios, al estado de sesión y al mensaje que recibe la aplicación.

Los objetos que nacen de `{}` y reciben sus claves en ejecución comparten en todo el proceso una tabla de formas con un máximo. En un proceso vacío caben 1 502 nuevas; con zapo o Baileys cargadas, ninguna, porque su protobuf la llena. A partir de ahí cada clave añadida cuesta unos 0,65 µs, veinte veces más **[M]**. Este dato no es previo al diseño: apareció al buscar por qué los códecs daban resultados distintos en cada proceso.

## 5. Problemas recurrentes en los issues

| Problema | Dónde aparece [L] | Qué hará Argotic |
| --- | --- | --- |
| Memoria sin techo por cachés con caducidad pero sin tamaño máximo | Baileys [#1377](https://github.com/WhiskeySockets/Baileys/issues/1377), [#2344](https://github.com/WhiskeySockets/Baileys/issues/2344), [#2090](https://github.com/WhiskeySockets/Baileys/issues/2090) | Toda caché tiene un máximo de entradas. Una prueba comprueba que nada más crece con la gente que escribe |
| Archivo de mensajes en Redis que crece hasta 9 GB con 180 conexiones | zapo [#235](https://github.com/vinikjkkj/zapo/issues/235) | La librería no guarda historial. Solo persiste el estado que exige el protocolo |
| Multimedia completa en memoria | Baileys [#745](https://github.com/WhiskeySockets/Baileys/issues/745), [#2104](https://github.com/WhiskeySockets/Baileys/issues/2104); whatsmeow [#384](https://github.com/tulir/whatsmeow/issues/384) | Subida y descarga en streaming, con memoria constante |
| Sesiones rotas (`Bad MAC`) y claves privadas en los registros | Baileys [#1769](https://github.com/WhiskeySockets/Baileys/issues/1769) | Confirmar el estado antes de escribir en el socket; los errores nunca incluyen material de claves |
| Bucles de reconexión | Baileys [#2249](https://github.com/WhiskeySockets/Baileys/issues/2249), [#1771](https://github.com/WhiskeySockets/Baileys/issues/1771) | Reconexión incluida, con backoff, aleatoriedad y clasificación de cierres definitivos |
| `<status>` sin confirmar: el servidor corta la conexión cada 50 minutos | Baileys [#2858](https://github.com/WhiskeySockets/Baileys/issues/2858), zapo [#351](https://github.com/vinikjkkj/zapo/issues/351) | Toda stanza que lo exige se confirma, aunque no se reconozca su contenido |
| La entrada se detiene con más de 100 stanzas offline | Baileys [#2858](https://github.com/WhiskeySockets/Baileys/issues/2858) | Pedir lotes hasta que el servidor confirme el final |
| Deja de recibir pasado un tiempo | zapo [#175](https://github.com/vinikjkkj/zapo/issues/175) | Keepalive con plazo y reconexión forzada si no hay respuesta |
| WASM con SIMD en CPU sin soporte | Baileys [#2380](https://github.com/WhiskeySockets/Baileys/issues/2380) | Sin WASM ni binarios nativos propios |

## 6. El protocolo, en resumen

Todo lo de esta sección es **[L]**, contrastado entre whatsmeow y zapo, salvo donde se dice otra cosa.

**Transporte.** WebSocket contra `wss://web.whatsapp.com/ws/chat`. La primera trama lleva la cabecera `WA`, `6` y la versión del diccionario. Cada mensaje va precedido de 3 bytes de longitud en big-endian.

**Noise.** Patrón XX con X25519, AES-256-GCM y SHA-256. El certificado del servidor es una cadena de dos eslabones firmada con XEdDSA por una raíz conocida. El nonce son 12 bytes con un contador en los 4 últimos.

**Nodos binarios.** Árbol de etiqueta, atributos y contenido. Las cadenas frecuentes se sustituyen por un índice en uno de cinco diccionarios; números y hexadecimal se empaquetan a 4 bits. El primer byte indica si el resto está comprimido con zlib.

**Signal.** X3DH y Double Ratchet para chats individuales; sender keys para grupos. Las firmas son XEdDSA: verificación Ed25519 con la clave de Montgomery convertida y el signo en el bit alto de `s`.

**Vinculación.** Con QR, el cliente publica referencia, claves y secreto; el teléfono devuelve una identidad firmada que hay que verificar y contrafirmar. Con código, ambas partes derivan claves de un código de 8 caracteres mediante PBKDF2 con 131 072 iteraciones.

**Direcciones.** Cada usuario tiene número (PN) e identificador opaco (LID). Las sesiones Signal se guardan bajo el LID cuando se conoce, y hay que migrarlas si aparece después.

**Nombres de usuario.** Quien tiene uno puede ocultar su número. Sus mensajes llevan `username` en lugar de `sender_pn`, y en los grupos `participant_username` **[M]**. Para crear un grupo con esa persona, o añadirla, hay que nombrarla con el LID y el nombre de usuario; con el LID solo, WhatsApp responde `400: bad-request` **[M]**. Es lo que hace el código público de WhatsApp Web (`WAWebGroupMutationParticipantUtils`), que manda el número o el nombre de usuario según lo que conozca **[L]**. Baileys 7.3.0 (`src/Socket/groups.ts`) y zapo-js 1.14.0 (`src/transport/node/builders/group.ts`) mandan solo la dirección que les da la aplicación **[L]**.

**App state.** Cinco colecciones de mutaciones cifradas con AES-CBC, cada una con MAC de índice y de valor. La integridad de la colección se resume en un LTHash de 128 bytes con suma modular de enteros de 16 bits.

**Mensajes anteriores.** Se le piden al teléfono, que contesta en uno o dos segundos mientras tiene WhatsApp abierto **[M]**. Cuenta hacia atrás desde el mensaje que se le da y después quita los que el dispositivo recibió desde que se vinculó: en un chat con 19 entradas de ese día y 6 anteriores, pedir 10 devuelve cero y pedir 25, las 6 **[M]**. Sin un mensaje de partida empieza en el momento de la vinculación, y si no tiene el que se le da, no contesta **[M]**. La petición lleva también la hora del mensaje, que WhatsApp Web manda en milisegundos y whatsmeow (`send.go`) en segundos **[L]**. El teléfono de la prueba contestó lo mismo con las dos **[M]**.

**Multimedia.** Una clave de 32 bytes se expande con HKDF a IV, clave AES, clave MAC y clave de referencia. El archivo se cifra con AES-256-CBC seguido de 10 bytes de HMAC. La URL de subida contiene el SHA-256 del resultado, así que hay que cifrarlo entero antes de empezar.

**Criptografía poscuántica.** Hay una variante con PQXDH y Noise con ML-KEM, que se usa solo si el servidor la activa y que en Node.js necesita la versión 24.7 o posterior **[L]**. Argotic no la incluye en su primera versión; es una limitación documentada.

## 7. Decisiones

### Se adopta

- Criptografía simétrica síncrona, como zapo. Las cifras de la sección 4 lo respaldan.
- Caché acotada de mensajes enviados para responder a peticiones de reintento, como whatsmeow.
- Persistir el estado Signal por lotes y en una sola transacción, como el núcleo de Baileys.
- Raíz de certificado configurable, para poder conectar con un servidor simulado. Las tres lo permiten.

### Se hace distinto

| Decisión | Motivo |
| --- | --- |
| Ruta de entrada sin ningún `await` cuando la sesión está en caché | Del socket al evento en una sola pila, sin que otro trabajo se intercale |
| X25519 síncrono | 32 µs frente a 71 µs del pool |
| Generar la clave de trinquete al enviar, no al recibir | Lo permite la [especificación, sección 8.5](https://signal.org/docs/specifications/doubleratchet/#deferring-new-ratchet-key-generation). Ahorra unos 76 µs por mensaje recibido cuando no se responde |
| Claves de firma derivadas de una semilla Ed25519 | La firma nativa de Node.js resulta válida como XEdDSA. Comprobado 40 de 40 veces **[M]**. Evita aritmética de curva en JavaScript para las claves propias |
| Esquema protobuf como texto compacto, interpretado bajo demanda | Evita cargar megabytes de código estático |
| WebSocket propio sobre `net` y `tls` | Cabecera, longitud, texto cifrado y etiqueta se escriben en un solo buffer; la lectura usa un buffer compartido |
| Almacén reducido a seis operaciones sobre claves y valores | Un backend nuevo cabe en unas cien líneas y no hay que configurar dominios |
| Estado de sesión mutable, con copia solo al confirmar | Menos objetos por mensaje |
| Reconexión incluida | Sin ella, cada aplicación tiene que escribir la suya |

### Se descarta

- **Workers y WASM en la ruta de mensajes.** El viaje cuesta lo mismo que el trabajo.
- **HMAC y HKDF compuestos sobre `crypto.hash`.** Sería más rápido, unos 5 µs frente a 14 µs por HKDF según las cifras de la sección 4, pero supone no usar las primitivas auditadas de `node:crypto`. Queda anotado como optimización posible.

## 8. Funciones que cubren carencias frecuentes

1. **Reconexión y cierre clasificado.** La aplicación recibe si el cierre es temporal, si requiere volver a vincular o si la cuenta está bloqueada.
2. **Importación de sesiones de Baileys.** Cambiar de librería sin volver a escanear el QR.
3. **Cola con prioridades, ritmo e idempotencia.** Hoy cada bot la reescribe.
4. **Servidor simulado sin dependencias**, incluido en el paquete, con contactos que cifran y descifran de verdad.
5. **Límites de memoria verificados** por una prueba, no solo documentados.
6. **Grupos con quien oculta su número.** El nombre de usuario que WhatsApp exige se aprende de los mensajes, o se pregunta, sin que la aplicación tenga que saberlo.
