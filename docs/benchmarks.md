# Benchmarks

*Argotic · Developed By Soblend Development Studio*

Comparación de Argotic con [Baileys](https://www.npmjs.com/package/baileys) en la misma máquina, con las mismas cargas y contra el mismo servidor simulado.

## Cómo repetirla

```sh
npm install
npm run bench
```

Compila la librería, ejecuta cinco rondas de cada caso con las dos librerías y guarda los resultados en `bench/results.json`. Tarda alrededor de media hora. También se puede pedir algo más corto:

```sh
npm run bench -- conversation-sqlite --rounds 3   # un caso
npm run bench -- --quick                          # comprobar que todo funciona, sin valor como medida
npm run bench -- codec --save                     # repetir un caso y cambiar solo sus resultados
npm run bench:publish                             # llevar los resultados a los documentos
npm run bench:network                             # la red y los servidores de WhatsApp, aparte
```

## Qué se mide

| Caso | Qué hace |
| --- | --- |
| Un texto en un chat 1:1 | 20 personas escriben por turnos a un bot, que responde a cada una. 1 000 turnos de calentamiento y 2 000 medidos por ronda. |
| Tantos textos como sea posible | 10 000 textos hacia el bot, y después 10 000 desde él con 32 envíos simultáneos. |
| Memoria | 100 sesiones vinculadas en un proceso; cada una conversa con 10 personas. |
| Arranque | Un proceso nuevo carga la librería, abre su almacén y conecta una sesión ya vinculada. 10 arranques por ronda. |
| Cifrado Signal | Dos dispositivos de la misma librería que se escriben, con el almacén en memoria. |
| Códecs | Los nodos binarios y los mensajes protobuf que más ve un bot. |

- **Texto entrante**: desde que el proceso lee el mensaje del socket hasta que la aplicación recibe el evento.
- **Texto saliente**: desde la llamada a `send()` hasta que el mensaje se escribe en el socket.
- **Bucle de eventos ocupado**: tiempo que cada mensaje impide atender otra cosa. Es lo que limita cuántas sesiones caben en un proceso, y la cifra que mejor compara la capacidad: los mensajes por segundo incluyen esperar al servidor simulado, que comparte la máquina y frena más a quien va más rápido.
- **Memoria por sesión**: lo que crece el proceso entre las sesiones 10 y 100, dividido entre 90. Las diez primeras también cargan lo que todas comparten. *Heap* son los objetos y los buffers, incluida la memoria de WebAssembly; *RSS*, todo lo que el proceso pide al sistema.

## Cómo se mide

- **El reloj está fuera de las librerías.** Se intercepta el punto en que Node.js entrega los datos del socket y el punto en que los escribe, que es el mismo para las dos aunque usen clientes WebSocket distintos.
- **Un proceso nuevo por medida**, con las librerías en distinto orden en cada ronda. Los percentiles se calculan con las muestras de todas las rondas; las cifras únicas son la mediana de las rondas.
- **El servidor simulado corre en otro proceso.** Es el de `argotic/testing`. Baileys, sin modificar, vincula, recibe y responde contra él. Los mensajes que envía ya están cifrados antes de empezar a medir, y nunca hay más de 1 000 en camino.
- **La máquina no está dedicada.** Es un portátil que se usa para otras cosas mientras tanto. Como las librerías se alternan en cada ronda, esa carga les toca a las dos, pero las cifras cambian un 10 o un 20 % de una medición a otra, y más en los percentiles altos.
- **Argotic se mide compilado**, desde `dist/`, que es lo que se instala.
- **Los códecs se miden después de una recolección de memoria.** V8 solo recuerda un número limitado de formas de objeto en todo el proceso, y el protobuf de Baileys las agota al cargarse. Según lo que quede libre, tarda lo que dicen las tablas o el triple. La recolección lo deja en su mejor caso; a Argotic no le afecta ([por qué](architecture.md#objetos-cuyas-claves-vienen-de-fuera)).

Cada librería se configura como mejor funciona:

- **Baileys** lleva un logger que no escribe. En memoria usa un `Map` sin copias, y en SQLite su propio `useSqliteAuthState`, con una base por sesión.
- **SQLite**: las dos usan WAL y `synchronous = NORMAL`. Argotic, a través de `node:sqlite`; Baileys, de `better-sqlite3`.

## Resultados

<!-- benchmarks -->

Medido el 2026-12-23 con Node.js 22.23.2, AMD Ryzen 5 7520U with Radeon Graphics (8 hilos), 15 GB de memoria y Windows 11 Pro (x64). Rondas: 5. Donde hay tres cifras, son p50 / p95 / p99.

### Un texto en un chat 1:1 (almacén en memoria)

|                                            |       Argotic 0.1.0 |     Baileys 7.3.0 |
| ------------------------------------------ | ------------------: | ----------------: |
| Texto entrante, del socket al evento (ms)  | 0,494 / 0,873 / 1,1 | 1,77 / 2,68 / 3,5 |
| Texto saliente, de `send()` al socket (ms) | 0,664 / 1,42 / 1,77 | 1,7 / 2,87 / 4,06 |

### Un texto en un chat 1:1 (almacén en SQLite)

|                                            |        Argotic 0.1.0 |      Baileys 7.3.0 |
| ------------------------------------------ | -------------------: | -----------------: |
| Texto entrante, del socket al evento (ms)  | 0,454 / 0,782 / 1,06 | 2,06 / 3,25 / 4,56 |
| Texto saliente, de `send()` al socket (ms) |  0,879 / 1,69 / 3,25 | 2,54 / 4,45 / 6,55 |

### Tantos textos como sea posible (almacén en memoria)

|                                                       | Argotic 0.1.0 | Baileys 7.3.0 |
| ----------------------------------------------------- | ------------: | ------------: |
| Textos entrantes por segundo                          |          4930 |          1080 |
| Textos salientes por segundo                          |          4490 |           310 |
| Bucle de eventos ocupado por cada texto entrante (ms) |         0,124 |         0,845 |
| Bucle de eventos ocupado por cada texto saliente (ms) |         0,194 |          3,23 |
| Procesador por texto entrante, todos los hilos (ms)   |         0,164 |         0,983 |
| Procesador por texto saliente, todos los hilos (ms)   |          0,25 |          3,42 |

### Tantos textos como sea posible (almacén en SQLite)

|                                                       | Argotic 0.1.0 | Baileys 7.3.0 |
| ----------------------------------------------------- | ------------: | ------------: |
| Textos entrantes por segundo                          |          4970 |           650 |
| Textos salientes por segundo                          |          3510 |           198 |
| Bucle de eventos ocupado por cada texto entrante (ms) |         0,121 |          1,45 |
| Bucle de eventos ocupado por cada texto saliente (ms) |         0,256 |          5,06 |
| Procesador por texto entrante, todos los hilos (ms)   |         0,166 |          1,61 |
| Procesador por texto saliente, todos los hilos (ms)   |         0,284 |          5,26 |

### Memoria con 100 sesiones (almacén en SQLite)

|                                | Argotic 0.1.0 | Baileys 7.3.0 |
| ------------------------------ | ------------: | ------------: |
| Cargar la librería, heap (MiB) |          5,98 |          25,3 |
| Cargar la librería, RSS (MiB)  |          10,9 |          38,6 |
| Cada sesión, heap (KiB)        |          74,6 |          2160 |
| Cada sesión, RSS (KiB)         |           246 |          3460 |
| Todo el proceso, RSS (MiB)     |           134 |           486 |

### Arranque de un bot (almacén en SQLite)

|                                                  |    Argotic 0.1.0 |   Baileys 7.3.0 |
| ------------------------------------------------ | ---------------: | --------------: |
| Cargar la librería y abrir su almacén (ms)       |  199 / 258 / 324 | 532 / 751 / 807 |
| Conectar una sesión que ya estaba vinculada (ms) | 27,3 / 36,4 / 46 | 171 / 225 / 291 |

### Cifrado Signal

|                                                              |     Argotic 0.1.0 |     Baileys 7.3.0 |
| ------------------------------------------------------------ | ----------------: | ----------------: |
| Cifrar en la misma cadena (µs)                               |  46,5 / 125 / 299 |   188 / 482 / 853 |
| Descifrar en la misma cadena (µs)                            | 42,1 / 92,4 / 210 |   175 / 508 / 733 |
| Descifrar y responder, con claves nuevas en ambos lados (µs) |   266 / 493 / 807 | 808 / 1480 / 2790 |
| Cifrar para un grupo (µs)                                    |  70,4 / 127 / 201 | 244 / 1440 / 3450 |
| Descifrar de un grupo (µs)                                   |   149 / 264 / 440 |   241 / 454 / 701 |

### Códecs

|                                                         |   Argotic 0.1.0 |    Baileys 7.3.0 |
| ------------------------------------------------------- | --------------: | ---------------: |
| Decodificar un texto entrante (µs)                      |   2 / 2,8 / 3,8 | 3,9 / 7,9 / 14,5 |
| Codificar un texto saliente para tres dispositivos (µs) | 3,2 / 4,7 / 5,9 | 23,3 / 40 / 73,7 |
| Codificar un acuse de recibo (µs)                       | 0,9 / 1,3 / 1,8 |    3,5 / 5,1 / 9 |
| Decodificar el contenido de un texto (protobuf) (µs)    | 0,9 / 1,4 / 1,8 |  0,8 / 1,1 / 1,4 |
| Codificar el contenido de un texto (protobuf) (µs)      | 0,8 / 2,2 / 3,4 |    1 / 1,7 / 2,6 |
| Decodificar un grupo de 256 miembros (µs)               | 200 / 302 / 496 | 387 / 774 / 1160 |

<!-- /benchmarks -->

## El objetivo: menos de 10 ms

Argotic se propuso procesar un texto de un chat 1:1, con la sesión Signal ya establecida, en menos de 10 ms en el percentil 99, sin contar la red. Con SQLite son 1,06 ms al recibir y 3,25 ms al enviar. Baileys también baja de 10 ms.

En los envíos más lentos, casi la mitad del tiempo es de la base de datos: con el almacén en memoria son 1,77 ms.

## Dónde no gana Argotic

- **Decodificar protobuf**: 0,9 µs por mensaje frente a los 0,8 de Baileys, que usa código generado para cada tipo. Argotic interpreta el esquema.
- **Codificar protobuf, en los casos lentos**: 2,2 µs en el percentil 95, frente a los 1,7 de Baileys. En la mediana va por delante, con 0,8 frente a 1.

En los percentiles altos las diferencias pequeñas cambian de una medición a otra.

## Qué cambió al optimizar

Las dos primeras filas son medianas de cinco rondas en las que se alternaron la versión anterior y la nueva, con el almacén en memoria. La tercera se midió en un proceso con la tabla de formas ya llena. Son de otro momento que las tablas de arriba y no se pueden comparar con ellas.

| Qué señalaba el perfil | Cambio | Antes | Después |
| --- | --- | ---: | ---: |
| Cada escritura en el socket costaba más que cifrar el mensaje | Una sola escritura por vuelta del bucle de eventos, y el contenido se codifica una vez para todos los dispositivos | 1,05 ms por texto saliente | 0,86 ms |
| Responder exige un par de claves X25519 nuevo, unos 45 µs | Hay pares preparados, que se reponen cuando el proceso está libre | 0,86 ms por texto saliente | 0,76 ms |
| Decodificar era cuatro veces más lento si otra librería agotaba las formas de V8 | Los objetos con claves de fuera tienen su propia tabla | 8,1 µs por nodo | 2,0 µs |

HKDF ocupa un 14 % del procesador con carga y podría costar menos de la mitad sin las funciones de `node:crypto`. No se hizo: la librería usa siempre sus primitivas.

## La red, aparte

Lo que un mensaje tarda en viajar depende de la conexión y de los servidores de WhatsApp. No lo cambia ninguna librería y pesa mucho más que todo lo anterior. `npm run bench:network` mide lo que se puede medir sin una cuenta; el 23-12-2026, desde la misma máquina, diez veces cada cosa:

| | Mediana | Máximo |
| --- | ---: | ---: |
| Una ida y vuelta a `web.whatsapp.com`, al abrir una conexión TCP | 113 ms | 125 ms |
| De `connect()` al primer código QR | 1 153 ms | 2 227 ms |

Con una cuenta vinculada, el mismo día, doce textos al chat de la cuenta consigo misma:

| | Mediana | Máximo |
| --- | ---: | ---: |
| De `send()` al socket, que es lo que tarda Argotic | 1,0 ms | 6,2 ms |
| Del socket a la confirmación de WhatsApp | 234 ms | 250 ms |

Un bot al que otra persona le escribía `/ping` tardó entre 193 y 280 ms desde que le llegaba el mensaje hasta que WhatsApp aceptaba la respuesta. `npm run test:account` repite la medida de los textos con cualquier cuenta.
