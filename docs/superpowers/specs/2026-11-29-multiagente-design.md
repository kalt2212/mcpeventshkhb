# Multiagente coordinado y multi-LLM — ampliación del diseño

Fecha: 2026-11-29 · Estado: aprobado por el autor ("tiene que ser multiagente y
multi LLM", "tira con la coordinada"). Amplía
`2026-11-29-homebridge-events-mcp-design.md`.

## Intención

Varios agentes, quizá de distintos LLM y en distintos clientes, comparten la
misma casa. Tienen que poder repartirse lo que pasa sin pisarse: que no actúen
dos sobre el mismo evento y que no se despierten unos a otros en bucle.

## Qué faltaba

- **Identidad:** un único token; el servidor no distinguía agentes.
- **Coordinación:** todos los suscritos a un evento se despertaban y actuaban.
- **Bucles:** un cambio hecho por un agente era indistinguible de uno físico.
- **Aislamiento:** cada sesión de Claude Code (stdio) era un proceso aparte, sin
  nada en común con los demás.

## Diseño

### 1. Un servidor compartido con agentes con nombre

El modo `--http` pasa a ser el modo principal cuando hay más de un agente. El
fichero de configuración admite:

```json
{
  "agents": [
    { "name": "salon-claude", "tokenEnv": "HB_TOKEN_CLAUDE", "role": "control" },
    { "name": "guardia", "tokenEnv": "HB_TOKEN_GUARDIA", "role": "security" },
    { "name": "informes", "tokenEnv": "HB_TOKEN_INFORMES", "role": "read" }
  ]
}
```

- El token (mínimo 16 caracteres) se lee de la variable de entorno indicada;
  nunca va en el fichero.
- Roles: `read` (solo leer y recibir eventos), `control` (además cambiar
  accesorios no protegidos), `security` (además los protegidos).
- Compatibilidad: sin `agents`, `HOMEBRIDGE_EVENTS_TOKEN` define un único agente
  `default` con rol `control`, o `security` si se arranca con
  `--allow-security-control`.
- Por stdio directo el agente se llama `local` (o `--agent <nombre>`), con el
  mismo criterio de rol.
- Nombres: 1–32 caracteres, letras, dígitos, guion y guion bajo; únicos.

### 2. Autoría: quién ha causado cada cambio

Cuando un agente cambia algo con `set_accessory`, el servidor recuerda durante
10 segundos (accesorio, característica, valor) → agente. Los eventos que
resulten de ese cambio llevan `data.causedBy: "<agente>"`. Para cerraduras y
garajes, donde se escribe un estado *objetivo* y lo que cambia después es el
estado *actual*, la autoría se aplica a cualquier característica de ese
accesorio durante esos 10 segundos.

**Regla anti-bucle:** por defecto una suscripción **no** recibe eventos causados
por agentes. Excepción: los eventos prioritarios (`security.changed`, humo, CO,
fuga) se entregan siempre, también si los causó un agente: que otro agente abra
una cerradura es algo que los demás deben poder ver. Para recibir también el
resto, toda suscripción acepta el argumento `includeAgentCaused: true`.

### 3. Reclamar eventos

Herramienta `claim_event {eventId, note?}`: el primer agente que reclama un
evento se lo queda. Respuesta al ganador: confirmación. Respuesta a los demás:
quién lo tiene, desde cuándo y su nota, con la indicación de no actuar.
Reclamar dos veces el mismo agente es idempotente. `recent_events` muestra quién
tiene cada evento. Las reclamaciones viven lo que vive el evento en el búfer.

Las instrucciones del servidor piden al agente reclamar antes de actuar cuando
el evento puede haber llegado a otros.

### 4. Modo puente para Claude Code

`homebridge-events-mcp --connect http://127.0.0.1:8765/mcp` (token en
`HOMEBRIDGE_EVENTS_TOKEN`). El proceso stdio ya no habla con Homebridge: es un
cliente del servidor compartido.

- Las herramientas del servidor se ofrecen tal cual (se reenvían), con la
  identidad y el rol del token usado.
- Las vigilancias (`watch_event`…) siguen siendo locales a la sesión. Cada
  vigilancia abre un `events/stream` estándar contra el servidor compartido y
  cada evento que llega pasa por el mismo límite de despertares y sale como
  `notifications/claude/channel`.
- Si el stream se corta, se reabre con el último cursor tras una espera corta.
- Si el servidor compartido no responde, las herramientas devuelven un error
  claro y el puente sigue reintentando.

El puente es, en la práctica, un adaptador "MCP Events → Channel de Claude
Code".

### 5. Multi-LLM

Nada del núcleo depende del modelo. Se documenta en el README cómo conectar:
cualquier cliente MCP con HTTP y cabecera Bearer (herramientas y
`wait_for_event`), clientes con MCP Events (poll/push), y Claude Code (puente o
stdio directo). Las descripciones de herramientas e instrucciones no nombran a
ningún modelo ni cliente salvo donde describen el canal.

## No-objetivos

- Modo webhook (sigue fuera: exige URL pública).
- Mensajería directa entre agentes: se coordinan a través de la casa (eventos,
  autoría y reclamaciones), no chateando.
- Liberar o traspasar reclamaciones.
- Persistencia de reclamaciones o autoría entre reinicios.

## Anti-objetivos

- Dos agentes actuando sobre el mismo evento sin saberlo.
- Agentes despertándose en cadena por los cambios de otros.
- Que un agente de rol `read` o `control` consiga accionar algo que su rol no
  permite por cualquier vía (incluido el puente).

## Pruebas

- Unitarias: roles, autoría (incluido el caso objetivo→actual), filtro
  anti-bucle y su excepción prioritaria, reclamaciones (carrera, idempotencia).
- Integración contra Homebridge real: dos agentes con tokens distintos en el
  mismo servidor; uno cambia una luz y el otro no se despierta; ambos reclaman
  el mismo evento y solo uno gana; un agente `read` no puede cambiar nada; el
  puente entrega por canal un evento del servidor compartido.

## Riesgo

La autoría es una heurística por ventana de tiempo: un cambio físico idéntico
al que acaba de pedir un agente, dentro de esos 10 segundos, se atribuirá al
agente. Se acepta: el efecto es no despertar a otros por un cambio que de todos
modos coincide con lo que el agente pidió.

## Ampliación: agentes en la nube (ChatGPT, Grok)

Estado: pedido por el autor ("sobre todo con ChatGPT y Grok y opencode y
OpenRouter y NVIDIA").

Hechos comprobados:

- opencode, OpenClaw y Hermes Agent corren en la máquina del usuario y admiten
  stdio y HTTP con cabecera. opencode 1.19.6 se ha probado contra este servidor.
- OpenRouter y NVIDIA son proveedores de modelos, no clientes MCP.
- ChatGPT y Grok corren en la nube: exigen un servidor accesible desde internet.
- Los conectores propios de ChatGPT admiten "sin autenticación" u OAuth, no un
  token en cabecera. ChatGPT solo usa MCP Events en modo webhook.
- No se ha encontrado soporte de MCP Events en Grok.

Decisiones (mías):

- **Modo público opcional**, apagado por defecto, activado con
  `--public-host <nombre>`. El servidor nunca abre nada hacia fuera; el túnel
  HTTPS lo monta el usuario.
- **Token en la ruta** (`/mcp/<token>`, mínimo 32 caracteres) en vez de OAuth:
  es lo único que ChatGPT acepta sin implementar un servidor de autorización.
  Es más débil que una cabecera (una URL se filtra con más facilidad) y así se
  documenta.
- **Solo lectura por defecto** para quien entra por URL; `cloudControl` lo
  levanta por agente.
- **Entrega webhook** según SEP-3415: verificación por desafío, firma Standard
  Webhooks, reintentos con espera creciente, suspensión tras fallos repetidos,
  un `webhook-id` propio de cada mensaje (un evento en una suscripción), que se
  conserva en sus reintentos y no se deriva del `eventId`, `410` como rechazo
  de ese evento sin tocar la suscripción, y
  protección SSRF (solo https, resolución previa, solo direcciones públicas,
  conexión a la dirección comprobada, sin redirecciones).
- Suscripciones en memoria con caducidad; no se concede "sin caducidad".

No verificado: ChatGPT y Grok reales.

## Ampliación: integración con OpenClaw y Hermes Agent

Estado: pedido por el autor ("importante es integrar bien con Hermes y OpenClaw").

Comprobado en vivo, con ambos instalados:

- OpenClaw 2026.9.2 y Hermes Agent 0.19.0 conectan a este servidor por HTTP con
  cabecera (7 herramientas) y por stdio (10).
- OpenClaw: `POST /hooks/wake` con `Authorization: Bearer <hooks.token>` y cuerpo
  `{text, mode}` responde `200 {ok:true, eventOutcome:"queued"}` y arranca una
  ejecución del agente; token incorrecto, 401.
- Hermes: `POST /webhooks/<ruta>` firmado al estilo Svix/Standard Webhooks con el
  secreto de la ruta (`whsec_` + base64, o la cadena tal cual) responde 202 y
  arranca una ejecución. Hermes 0.19 solo mira las cabeceras `svix-*`.

Diseño: cada agente del servidor compartido puede declarar un destino `wake`
(`openclaw`, `hermes` o `webhook`). Ese agente tiene su propio puente de
vigilancias (mismo límite de avisos y prioridades que el canal de Claude Code) y
recibe las herramientas de vigilancia por HTTP. La URL del destino la escribe el
dueño, así que es de confianza y puede ser local; no pasa por la protección SSRF
de los webhooks que piden los suscriptores.

Comprobado después: el código actual de Hermes (2026.9.24) conecta, admite el
aviso y arranca la ejecución; mira primero las cabeceras `svix-*` y solo si no
están las `webhook-*`, así que enviar ambas es compatible con las dos épocas.
OpenManus conecta con su propio cliente MCP por stdio usando `--env-file`.

No verificado: lo que hace el modelo tras despertar (no hay clave de modelo en
el entorno de pruebas).
