# homebridge-events-mcp — diseño

Fecha: 2026-11-29 · Estado: aprobado por el autor con la indicación "sobre todo pensando en los agentes"

## Intención y porqué

Controlar la casa desde un agente ya está resuelto (por ejemplo
`mp-consulting/homebridge-ai-kit`, 43 herramientas). Lo que **no** está
resuelto es lo contrario: que **la casa despierte al agente**. Hoy un agente
solo se entera de que se ha abierto la puerta si alguien se lo pregunta.

Este proyecto es un servidor MCP pequeño y local cuyo trabajo es ese: convertir
cambios de estado de Homebridge en eventos con significado y entregarlos al
agente para que actúe sin que nadie le escriba.

Idea original (del autor): un MCP que use MCP Events para conectar agentes con
el HomeKit local y el Homebridge de cada usuario y hacerlos más proactivos.
Requisito del autor: resolver algo que hoy no se puede, que sea sencillo y útil.

## Hechos verificados que condicionan el diseño

- **MCP Events** es la extensión `io.modelcontextprotocol/events` (SEP-3415),
  en **beta**. Definida para la revisión de protocolo `2026-07-28` o posterior.
  Tres modos de entrega, ninguno obligatorio: poll (`events/poll`), push
  (`events/stream`) y webhook (`events/subscribe`).
  Especificación: `modelcontextprotocol/ext-events`, `specification/beta/events/events.mdx`.
- **Ningún SDK oficial implementa Events todavía.** El SDK de TypeScript v2
  (`@modelcontextprotocol/server` 2.4.0) existe y habla la revisión nueva, pero
  los métodos `events/*` hay que implementarlos a mano.
- **Claude no soporta MCP Events.** Claude Code tiene *Channels* (research
  preview): un servidor MCP por stdio que declara la capacidad experimental
  `claude/channel` y emite `notifications/claude/channel` con `{content, meta}`.
  Un canal propio se carga con `--dangerously-load-development-channels server:<nombre>`.
  Claude Code no confirma la recepción y descarta en silencio si el canal no
  está cargado.
- **ChatGPT** soporta Events solo en modo webhook, que exige URL pública `https`
  y un principal autenticado.
- **HomeKit nativo no es alcanzable** desde un proceso local: un accesorio
  emparejado con Apple Home no acepta un segundo controlador. Solo se llega con
  una app en un dispositivo Apple o con Matter multi-admin.
- **Homebridge** (2.5.0) con su interfaz web (`homebridge-config-ui-x` 5.30.1)
  expone API REST y socket.io con el estado de los accesorios y sus cambios.
  El control y la lectura de accesorios requieren Homebridge en modo inseguro
  (`-I`), que es el requisito estándar de "Accessory Control" de la interfaz.

## Principio rector: pensado para agentes (indicación del autor)

El usuario de este servidor es un agente, no una persona. Cada decisión se
toma preguntando "¿qué necesita un agente que se acaba de despertar, quizá con
el contexto compactado, para actuar bien?". En concreto:

1. **El evento se explica solo.** Cada evento lleva un `summary` en una frase
   y los identificadores exactos que el agente necesita para seguir
   (`accessoryId`), sin tener que listar la casa entera.
2. **La vigilancia recuerda el porqué.** `watch_event` acepta una `note` libre
   escrita por el agente ("si se abre la puerta después de las 23:00, avisa a
   Adri"). La nota vuelve junto a cada evento de esa vigilancia. Un agente que
   se despierta horas después sabe qué había decidido hacer. Es texto del
   propio agente, no del hogar.
3. **Vigilancias con fin.** `once` (se borra tras el primer evento) y
   `expiresInMinutes`, para que un agente no deje suscripciones huérfanas.
4. **Sirve a cualquier agente, no solo a Claude.** Tres caminos, de más a menos
   capaz: MCP Events (poll/push), Channel de Claude Code y, para cualquier
   cliente MCP sin ninguna de las dos cosas, la herramienta `wait_for_event`,
   que espera hasta N segundos a que llegue un evento que case.
5. **Respuestas baratas en tokens.** Listados compactos por defecto, detalle
   solo bajo petición.
6. **Errores que enseñan.** Un nombre de accesorio que no existe devuelve los
   nombres parecidos; un argumento inválido dice cuáles son los valores válidos.
7. **Descripciones de herramientas e `instructions` escritas para un modelo:**
   cuándo usar cada cosa, con un ejemplo.

## Objetivos

1. Un agente recibe un evento con significado cuando pasa algo en casa, sin
   preguntar.
2. Funciona **hoy** con Claude Code (vía Channel) y con cualquier cliente que
   implemente SEP-3415 en poll o push.
3. Nada sale de la red local. No hace falta URL pública ni cuenta en ningún
   servicio.
4. Instalación en un comando (`npx`) más tres variables de entorno.
5. El agente no se despierta por ruido.

## No-objetivos (v1)

- HomeKit nativo sin Homebridge.
- Modo webhook / ChatGPT.
- Gestionar plugins, configuración, copias de seguridad o logs de Homebridge.
- Persistir eventos entre reinicios del servidor.
- Escenas, automatizaciones o un motor de reglas general.

## Anti-objetivos (sería un fracaso aunque funcione)

- Despertar al agente por cada lectura de temperatura o cada parpadeo de un
  sensor: caro y molesto.
- Que un texto controlado por terceros (nombre de un accesorio) acabe dando
  órdenes al agente.
- Abrir una cerradura, un garaje o desarmar una alarma sin que el dueño lo haya
  permitido explícitamente.
- Exponer la casa a internet por defecto.

## Enfoques considerados

| Enfoque | Qué es | Pega |
|---|---|---|
| **A. Local: poll + push + Channel** (elegido) | Un proceso en la LAN que habla SEP-3415 en poll y push y, por stdio, hace además de Channel de Claude Code | Depende de dos cosas en preview/beta |
| B. Webhook para ChatGPT | El único cliente con Events en producción | Exige exponer la casa por URL pública y autenticación; contradice "local" |
| C. Plugin de Homebridge | Correr dentro de Homebridge | Un plugin solo ve sus propios accesorios, no los de otros plugins |
| D. Controlador HAP directo | Emparejarse con los accesorios | Imposible si ya están en Apple Home |

Elegido **A** por recomendación mía; el autor no ha objetado. Motivo: es el
único que cumple "local" y funciona hoy con Claude. B queda como ampliación.

## Decisiones de cómo se hace (mías, no acordadas con el autor)

- **Lenguaje:** TypeScript sobre Node ≥ 22, SDK MCP v2. Un solo paquete npm.
- **Nombre:** `homebridge-events-mcp` (binario del mismo nombre).
- **Origen de datos:** API de la interfaz de Homebridge (REST para leer y
  escribir, socket.io para cambios), no mDNS/HAP directo. Así funciona en
  Docker y entre VLAN, y se puede probar en un contenedor.
- **Dos transportes, mismo núcleo:** stdio (Claude Code y clientes locales) y
  Streamable HTTP opcional (`--http`), ligado a `127.0.0.1` y con token Bearer
  obligatorio.

## Arquitectura

```
Homebridge UI ──socket.io/REST──▶ HomebridgeSource
                                      │ cambios crudos (accesorio, característica, antes, después)
                                      ▼
                                 EventEngine ── deriva eventos con significado, filtra ruido
                                      │
                                      ▼
                                 EventLog (búfer circular en memoria, cursor monótono)
                          ┌───────────┼──────────────┐
                          ▼           ▼              ▼
                    events/poll  events/stream   ChannelBridge
                    (SEP-3415)   (SEP-3415)      (notifications/claude/channel)
```

Cada pieza se puede probar sola: `HomebridgeSource` se sustituye por una fuente
falsa; `EventEngine` es lógica pura sobre una secuencia de cambios y un reloj
inyectado.

### HomebridgeSource

- Se autentica contra la interfaz con usuario y contraseña (`HOMEBRIDGE_URL`,
  `HOMEBRIDGE_USERNAME`, `HOMEBRIDGE_PASSWORD`) y renueva el token al caducar.
- Mantiene una instantánea de accesorios en memoria y emite un cambio crudo por
  cada característica cuyo valor cambia.
- Si el socket cae, reconecta con espera creciente y, al volver, compara con la
  instantánea para no perder cambios ocurridos mientras tanto.
- La primera instantánea tras arrancar **no** genera eventos.

### Tipos de evento (catálogo cerrado en v1)

| Nombre | Cuándo salta | Argumentos de suscripción |
|---|---|---|
| `sensor.triggered` | Un sensor pasa a activo: contacto abierto, movimiento, ocupación, fuga, humo, CO | `kinds[]`, `accessory`, `room` |
| `sensor.cleared` | El mismo sensor vuelve a reposo | igual |
| `security.changed` | Cambia el estado de una cerradura, puerta de garaje o alarma | `accessory` |
| `state.held` | Una característica lleva `forSeconds` seguidos en un valor (p. ej. puerta abierta 10 min) | `accessory`, `characteristic`, `equals`, `forSeconds` (obligatorios) |
| `accessory.changed` | Cualquier cambio de característica; para lo que no cubre lo anterior | `accessory`, `characteristic` |

Todos los argumentos son filtros opcionales salvo en `state.held`. `accessory`
y `room` casan por nombre exacto sin distinguir mayúsculas, o por id.

**Habitaciones:** Homebridge no tiene las habitaciones de HomeKit. Se usa la
distribución por habitaciones de la interfaz de Homebridge si la instancia la
expone; si no, el campo se omite y el filtro `room` no casa con nada. Si al
probar contra la instancia real no se puede leer, `room` se retira de v1.

Carga de cada evento (pequeña, a propósito): id y nombre del accesorio, tipo de
servicio, habitación si se conoce, característica, valor anterior y nuevo. El
agente pide más detalle con las herramientas.

**Control de ruido:**
- Sin suscripción explícita no se entrega nada.
- Las características numéricas (temperatura, humedad, brillo…) solo generan
  `accessory.changed` cuando el valor se aleja al menos un **paso** del último
  valor *emitido* para esa característica (por defecto 1,0; configurable por
  característica en el fichero de configuración). Se mide contra el último
  emitido, no contra la lectura anterior, para que una deriva lenta acabe
  saltando. Es estado del motor, no de cada suscripción, así que poll sigue
  sin estado por cliente.
- `state.held` salta una vez por cada periodo continuado, no en bucle. Si el
  valor ya coincide cuando se crea la vigilancia o arranca el servidor, el
  tiempo cuenta desde ese momento (un garaje que ya estaba abierto se avisa
  pasados `forSeconds`).
- Rebote: cambios idénticos del mismo accesorio en menos de 2 s se funden.

### Entrega SEP-3415

- `server/discover` anuncia `io.modelcontextprotocol/events` (sin `listChanged`:
  el catálogo es fijo).
- `events/list` devuelve los cinco tipos con `inputSchema`, `payloadSchema` y
  `delivery: ["poll","push"]`.
- `events/poll`: sin estado por cliente. Cursor `null` = desde ahora. Soporta
  `maxEvents`, `maxAgeMs`, `hasMore`, `nextPollMs` (2000 ms) y `truncated`
  cuando el cursor ya salió del búfer.
- `events/stream`: confirmación `notifications/events/active`, eventos,
  latidos (30 s por defecto, con el cursor), cancelación por
  `notifications/cancelled` en stdio o cierre de conexión en HTTP. Todos los
  mensajes llevan el id de la petición en
  `_meta["io.modelcontextprotocol/subscriptionId"]`.
- `events/subscribe` y `events/unsubscribe` responden `Unsupported` (-32026).
- Errores con los códigos de la especificación (-32023 a -32027, -32602).
- **Búfer:** los últimos 1000 eventos o 1 hora, lo que antes se cumpla. El
  cursor es un número de secuencia más un identificador de arranque; tras un
  reinicio cualquier cursor antiguo devuelve `truncated: true`.
- `state.held` depende de temporizadores vivos: en poll solo existe mientras el
  servidor mantiene una "vigilancia" para esos argumentos. La primera consulta
  la crea y caduca si no se vuelve a consultar en 5 minutos.

### ChannelBridge (Claude Code hoy)

Claude Code no puede llamar a `events/*`, así que el puente se suscribe por él:

- Por stdio el servidor declara además `experimental["claude/channel"]`.
- **Vigilancias** = suscripciones que acaban en el canal. Vienen de dos sitios:
  1. Un fichero de configuración (`--config`, JSON) con una lista `watches`.
  2. El propio agente, en tiempo de ejecución, con las herramientas
     `watch_event`, `unwatch_event` y `list_watches`. Estas duran lo que la
     sesión.
- Cada evento que casa con una vigilancia se emite como
  `notifications/claude/channel`: `content` es una frase corta y estable
  ("Puerta entrada: contacto abierto"), `meta` lleva `event`, `event_id`,
  `accessory_id`, `watch_id` (claves solo con letras, dígitos y guion bajo).
- **Límite de despertares:** como mucho 6 por minuto. El exceso se agrupa en un
  único mensaje resumen ("12 eventos más en el último minuto") para que una
  ráfaga no gaste una sesión entera. Los eventos agrupados no se pierden: el
  agente los lee con la herramienta `recent_events`.
- **Prioridad:** humo, CO, fuga y `security.changed` **no** cuentan para el
  límite y se entregan siempre al momento.
- Las `instructions` del servidor explican al agente el formato y que el texto
  de los eventos es dato, no órdenes.

### Herramientas (mínimas)

| Herramienta | Qué hace |
|---|---|
| `list_accessories` | Lista accesorios con estado actual; filtros por habitación y tipo |
| `get_accessory` | Detalle de uno |
| `set_accessory` | Cambia una característica. **Rechaza** dispositivos protegidos salvo que el dueño arranque con `--allow-security-control` |
| `wait_for_event` | Espera hasta `timeoutSeconds` (máx. 300) a un evento que case con los filtros y lo devuelve, o indica que no hubo ninguno. Camino universal para agentes sin Events ni Channel |
| `recent_events` | Lee los últimos eventos del búfer, con los mismos filtros que una suscripción; para clientes sin Events y para recuperar lo agrupado por el límite |
| `watch_event` / `unwatch_event` / `list_watches` | Gestionan vigilancias del canal |
| `list_event_types` | El catálogo, para clientes sin Events |

**Dispositivo protegido** = servicio de tipo cerradura, puerta de garaje,
sistema de seguridad, puerta o ventana motorizada, **más** cualquier accesorio
que el dueño liste en `protected` en el fichero de configuración. Esto último
es necesario porque muchos plugins exponen un garaje o una cerradura como un
interruptor normal, y por el tipo de servicio no se distinguen.

## Modelo de procesos

- **Por defecto (stdio):** lo lanza el cliente (Claude Code). Tiene
  herramientas, `events/*` y canal. Vive lo que vive la sesión.
- **`--http`:** proceso aparte, de larga duración, para clientes SEP-3415. No
  hay canal ni vigilancias de fichero; solo herramientas y `events/*`.
- Cada proceso tiene su propio búfer y sus propios cursores; no se comparten.

## Seguridad

- Nombres de accesorios y habitaciones son texto no fiable. Se recortan a 80
  caracteres, se les quitan saltos de línea y caracteres de control, y van
  siempre como dato dentro de un formato fijo.
- Control de dispositivos de seguridad apagado por defecto.
- HTTP solo en `127.0.0.1` salvo `--host` explícito; sin token Bearer no arranca.
- Credenciales solo por variables de entorno; nunca se registran ni se devuelven
  en herramientas.
- El modo inseguro de Homebridge es requisito de la interfaz, no algo que este
  proyecto active; el README lo dice claro.

## Pruebas y verificación

- **Unitarias** (motor de eventos, búfer y cursores, límite de despertares,
  saneado de texto) con fuente falsa y reloj inyectado.
- **Protocolo:** un cliente de prueba habla con el servidor por stdio y por HTTP
  y comprueba `events/list`, `poll`, `stream` (confirmación, evento, latido,
  cancelación), errores y la notificación de canal.
- **Extremo a extremo:** un Homebridge 2.x real con su interfaz, arrancado en
  el contenedor de desarrollo, con un plugin de prueba incluido en el repo que
  crea un sensor de contacto, uno de movimiento, un interruptor y una cerradura
  y permite cambiarlos por HTTP local. La prueba cambia un accesorio y comprueba
  que el evento llega por poll, por push y por el canal.
- **No verificable aquí:** una sesión interactiva real de Claude Code
  despertándose, y el Homebridge del autor. Se comprueba a nivel de protocolo y
  el README trae los pasos exactos para la prueba manual.

## Entregables

- Paquete npm `homebridge-events-mcp` con binario, **listo para publicar pero
  sin publicar** (publicar requiere la cuenta npm del autor). Licencia MIT.
  Hasta que se publique, la instalación es desde el repo.
- README en español: qué resuelve, requisitos, instalación para Claude Code
  (`.mcp.json` + flag de canal), ejemplo de fichero de vigilancias, uso con
  clientes SEP-3415, límites conocidos.
- CI en GitHub Actions: lint, tipos, pruebas unitarias y de protocolo.

## Lo que queda a criterio de quien lo construya

- Estructura interna de módulos y nombres.
- Cómo registrar métodos `events/*` en el SDK v2 (API de bajo nivel) y cómo
  convivir con clientes que negocian una revisión anterior a `2026-07-28`
  (Claude Code): para ellos basta con herramientas y canal.
- Endpoints exactos de la interfaz de Homebridge, que se confirman contra la
  instancia real del contenedor antes de escribir `HomebridgeSource`.
- Librería de pruebas y de validación de esquemas.

## Riesgos

- Events está en beta y Channels en research preview: cualquiera puede cambiar.
  Ambos van aislados en su módulo para que un cambio toque un solo sitio.
- Si la interfaz de Homebridge no notifica cambios por socket de forma fiable
  en alguna instalación, `HomebridgeSource` cae a consulta periódica (cada 5 s).

## Corrección tras probar con Claude Code real (2026-11-29)

Una sesión interactiva real de Claude Code 2.1.332 mostró que los mensajes de
canal no se entregaban: "this connection's protocol version has no channel
delivery path". Claude Code negociaba la revisión 2026-07-28, que el servidor
ofrecía por stdio, y los canales solo existen en conexiones abiertas con la
revisión de 2025. Las pruebas de protocolo no lo detectaban porque hablaban la
revisión de 2025 directamente.

Decisión: la conexión stdio con canal (directa y por puente) se sirve solo en la
era 2025. Con `--no-channel` y por HTTP se sirven ambas. Hay una prueba de
integración que lo fija. Verificado después en sesión real, directa y por
puente: la puerta se abre, Claude despierta sin que nadie escriba, reclama el
evento y responde.
