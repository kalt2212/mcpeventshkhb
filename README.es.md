# homebridge-events-mcp

> English: [README.md](README.md). Esta es la guía completa en español.

Un servidor MCP local que hace que **tu casa despierte a tu agente**.

Controlar HomeKit desde un agente ya está resuelto. Lo que no lo estaba es lo
contrario: que el agente se entere solo de que se ha abierto la puerta, de que
hay una fuga o de que el garaje lleva diez minutos abierto, y actúe sin que
nadie le escriba. Este servidor convierte los cambios de estado de
[Homebridge](https://homebridge.io) en eventos con significado y se los entrega
al agente.

```
Homebridge ──▶ homebridge-events-mcp ──▶ agente
                 "Front Door: contact opened
                  note: avisa a Adri"
```

## Para qué sirve de verdad

El caso para el que está hecho: tienes Homebridge en una Raspberry Pi, un NAS o
un contenedor, y un agente siempre encendido (OpenClaw, Hermes) con el que
hablas por WhatsApp o Telegram. Le dices una vez lo que te importa:

- *"Despiértate y avísame si la puerta del garaje lleva 10 minutos abierta."*
- *"Entre las 23:00 y las 07:00, dime si se abre la puerta de casa."*
- *"Si hay una fuga, humo o CO, avísame al momento."* (esto viene ya puesto)

A partir de ahí el agente duerme, sin gastar nada, hasta que ocurre justo eso.
Entonces se despierta con la frase de lo que ha pasado y la nota que él mismo
escribió, te lo cuenta por tu canal y, si quieres, actúa (enciende una luz,
pregunta antes de cerrar algo). Eso no lo hace una automatización de HomeKit,
que no razona ni conversa, y tampoco un agente que consulta la casa cada cinco
minutos: son 288 llamadas al modelo al día para enterarse tarde.

No necesita un Mac encendido ni Home Assistant, y funciona con cualquier
dispositivo que tenga plugin de Homebridge, esté o no certificado para HomeKit.

Por defecto todo ocurre en tu red local: no hay nube, ni cuenta, ni URL
pública. Abrirlo a agentes en la nube es una opción aparte que activas tú.

Está pensado para **varios agentes a la vez, de cualquier LLM**: comparten la
misma casa, cada uno con su identidad y sus permisos, y se reparten los eventos
sin pisarse ni despertarse en bucle.

## Estado

Versión 0.1, experimental. Se apoya en dos piezas que todavía pueden cambiar:

- **MCP Events** (`io.modelcontextprotocol/events`, SEP-3415): en beta.
- **Channels de Claude Code**: en *research preview*.

Está probado de extremo a extremo contra un Homebridge 2.5 real con accesorios
simulados, incluido el caso de tres agentes con roles distintos, el reinicio de
Homebridge, una sesión interactiva real de Claude Code que se despierta sola,
el paquete instalado sin dependencias de desarrollo, la imagen Docker, y el
recorrido completo de un usuario nuevo: `init`, `doctor`, vigilancia, reinicio
del servidor y vigilancia que sigue despertando al agente. Pruebas: 438 unitarias
en 30 ficheros, más 39 de integración. Ver también
[Límites conocidos](#límites-conocidos).

## Tres formas de que el agente se entere

| Camino | Para quién | Cómo |
|---|---|---|
| **Channel** | Claude Code | El agente crea vigilancias con `watch_event` y el evento le llega aunque esté inactivo |
| **MCP Events** | Clientes que implementan SEP-3415 | `events/list`, `events/poll` y `events/stream` |
| **`wait_for_event`** | Cualquier cliente MCP, con cualquier LLM | Una herramienta que espera hasta que ocurre un evento |

Nada del núcleo depende del modelo: cualquier cliente que hable MCP puede usar
las herramientas. Lo único exclusivo de un cliente concreto es el canal, que hoy
solo existe en Claude Code.

## Requisitos

- Node.js 22 o superior.
- Homebridge con su interfaz web (`homebridge-config-ui-x`) y un usuario de esa
  interfaz.
- Homebridge en **modo inseguro** (`-I`). Es el requisito estándar de la
  interfaz para ver y controlar accesorios ("Accessory Control"); este proyecto
  no lo activa por ti.

No funciona con HomeKit sin Homebridge: un accesorio emparejado con la app Casa
de Apple no acepta un segundo controlador.

## Instalación

Necesitas Node.js 22 o superior en la máquina donde lo vayas a ejecutar
(normalmente la misma de Homebridge).

```bash
npm install -g homebridge-events-mcp     # deja homebridge-events-mcp en tu PATH
```

Para trabajar sobre el código, desde una copia del repositorio:

```bash
git clone https://github.com/kalt2212/mcpeventshkhb.git && cd mcpeventshkhb
npm ci                  # instala y compila
npm install -g .        # opcional: usa esta copia como homebridge-events-mcp
```

No uses `npm install -g github:…`: npm no sabe compilar un paquete instalado
así de forma global, y falla.

### Puesta en marcha en tres comandos

```bash
homebridge-events-mcp init --for openclaw      # o hermes, claude-code, webhook
homebridge-events-mcp doctor --http --env-file ~/.homebridge-events-mcp/server.env \
  --config ~/.homebridge-events-mcp/agents.json --state ~/.homebridge-events-mcp/state.json
homebridge-events-mcp --http --env-file ~/.homebridge-events-mcp/server.env \
  --config ~/.homebridge-events-mcp/agents.json --state ~/.homebridge-events-mcp/state.json
```

**`init`** escribe una configuración que funciona tal cual en
`~/.homebridge-events-mcp/`: genera los tokens en un `server.env` que solo tú
puedes leer, deja puesta la vigilancia de fuga, humo y CO, escribe una unidad de
systemd, y te imprime los pasos exactos que siguen, incluidos los comandos para
conectar tu agente, sin enseñar ningún secreto. La contraseña de Homebridge
nunca se pasa como opción: la toma de `HOMEBRIDGE_PASSWORD` si está en el
entorno, y si no, la rellenas tú en `server.env`. Opciones: `--dir`,
`--homebridge-url`, `--homebridge-user`, `--agent`, `--role`, `--wake-url`,
`--no-safety-watches`, `--force`.

**`doctor`** recibe las mismas opciones con las que arrancas el servidor y
comprueba todo lo que puede fallar, diciendo cómo arreglarlo: que Homebridge
responde, que el usuario y la contraseña valen, que está en modo inseguro,
cuántos accesorios y sensores ve, que las vigilancias y los `protected` del
fichero nombran cosas que existen (con sugerencias si hay una errata), que el
destino de cada agente responde, que el fichero de estado se puede escribir, y
con qué reloj se evalúan las franjas horarias. No cambia nada en casa. Con
`--test-wake` manda además un aviso real a cada agente (arranca una ejecución).

```
 ok    Configuration read: a shared server for 1 agent: openclaw (control, woken through openclaw).
 ok    Signed in to Homebridge at http://127.0.0.1:8581 as "admin".
 ok    23 accessories, of which 6 sensors (doors, motion, leak, smoke) and 2 protected (…).
 FAIL  Watch 1 of agent "openclaw" (state.held) will never fire: No accessory called "Garage Dor". Did you mean: "Garage Door" (…)?
       -> Correct it in the configuration file.
```

### Como servicio

`init` deja una unidad de systemd con las rutas ya puestas, que solo puede
escribir en su propia carpeta:

```bash
sudo cp ~/.homebridge-events-mcp/homebridge-events-mcp.service /etc/systemd/system/
sudo systemctl enable --now homebridge-events-mcp
journalctl -u homebridge-events-mcp -f      # ahí está también el registro de auditoría
```

### Con Docker

Para quien tiene Homebridge en un contenedor. El `Dockerfile` está en la raíz y
hay un servicio de ejemplo en
[`examples/docker-compose.yml`](examples/docker-compose.yml):

```bash
# desde la raíz del repositorio
docker compose -f examples/docker-compose.yml run --rm -e HOMEBRIDGE_PASSWORD='…' homebridge-events \
  init --for openclaw --dir /data --homebridge-url http://<host-de-homebridge>:8581
docker compose -f examples/docker-compose.yml run --rm homebridge-events doctor --http \
  --env-file /data/server.env --config /data/agents.json --state /data/state.json
docker compose -f examples/docker-compose.yml up -d
```

La configuración y las vigilancias viven en el volumen `/data`. Pon `TZ` con tu
zona horaria: las franjas `during` se evalúan con el reloj del contenedor. Si el
gateway de tu agente escucha en el `127.0.0.1` de la máquina, el contenedor
necesita `network_mode: host`.

### A mano

Sin `init`, con variables de entorno:

| Variable | Qué es |
|---|---|
| `HOMEBRIDGE_URL` | URL de la interfaz de Homebridge, p. ej. `http://127.0.0.1:8581`. Si está en otra máquina (`http://192.168.1.10:8581`), añade `HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP=1`: ver [Seguridad](#seguridad) |
| `HOMEBRIDGE_USERNAME` | Usuario de la interfaz |
| `HOMEBRIDGE_PASSWORD` | Su contraseña |

### Claude Code

`.mcp.json` en tu proyecto (ajusta la ruta):

```json
{
  "mcpServers": {
    "homebridge-events": {
      "command": "homebridge-events-mcp",
      "args": ["--config", "/ruta/a/watches.json", "--state", "/ruta/a/state.json"],
      "env": {
        "HOMEBRIDGE_URL": "http://127.0.0.1:8581",
        "HOMEBRIDGE_USERNAME": "admin",
        "HOMEBRIDGE_PASSWORD": "…"
      }
    }
  }
}
```

Tener el servidor en `.mcp.json` da las herramientas. Para que además **empuje
eventos** a la sesión hay que cargarlo como canal. Durante la preview, un canal
propio se carga así:

```bash
claude --dangerously-load-development-channels server:homebridge-events
```

Al arrancar, Claude Code pide confirmar que cargas un canal de desarrollo. Si el
canal no está cargado, descarta los eventos en silencio; las herramientas
(incluida `wait_for_event`) siguen funcionando. En modo sin pantalla (`claude -p`)
esa confirmación no se puede dar, así que ahí no hay canal.

Detalle técnico que conviene conocer: Claude Code solo entrega mensajes de canal
en conexiones abiertas con la revisión de protocolo de 2025. Por eso la conexión
stdio con canal habla solo esa revisión; con `--no-channel` y en modo HTTP se
ofrece también la de 2026-07-28.

Luego basta con decirle al agente algo como: *"vigila la puerta de entrada y
avísame si se abre entre las 23:00 y las 07:00"*. Él crea la vigilancia, con la
franja horaria como filtro, de modo que de día no se le despierta para nada.

`homebridge-events-mcp init --for claude-code` te escribe este montaje.

## Compatibilidad con otros agentes

Tres familias, con una diferencia que importa: **dónde corre el agente**.

| Agente | Dónde corre | Cómo conecta | Estado |
|---|---|---|---|
| **Claude Code** | Tu máquina | stdio o puente, con canal | **Probado** en sesión real (Claude Code 2.1.332), directo y por puente: se abre la puerta y Claude despierta solo, reclama el evento y actúa |
| **opencode** | Tu máquina | stdio o HTTP con cabecera | **Probado**: opencode 1.19.6 conecta por ambos |
| **OpenClaw** | Tu máquina | stdio o HTTP con cabecera; despertar por su gateway | **Probado** con OpenClaw 2026.9.2: conexión y despertar |
| **Hermes Agent** | Tu máquina | stdio o HTTP con cabecera; despertar por su webhook | **Probado** con Hermes 0.19.0 y con el código actual (2026.9.24): conexión y despertar |
| **OpenManus** | Tu máquina | stdio (`--env-file`) | **Probado** con su propio cliente MCP: conexión y una llamada real. No tiene entrada para despertarlo: usa `wait_for_event` |
| **Mastra** (`@mastra/mcp`) | Tu aplicación | MCP Events nativo | **Probado** con 2.11.0 en los tres modos: poll, push y webhook (suscripción, verificación firmada del destino, entrega y baja) |
| Grok (grok.com y API de xAI) | Nube | URL pública con el token en la ruta | Requiere el [modo público](#agentes-en-la-nube-chatgpt-y-grok); construido según la documentación de xAI |
| ChatGPT | Nube | URL pública con el token en la ruta; eventos por webhook | Requiere el [modo público](#agentes-en-la-nube-chatgpt-y-grok); construido según la documentación de OpenAI |

**OpenRouter y NVIDIA no son clientes**: son proveedores de modelos. No se
conectan a un servidor MCP; lo hace el programa agente. Cualquier agente de la
tabla que corra en tu máquina funciona con los modelos que le configures, sean
de OpenRouter, de NVIDIA o de quien sea. A este servidor le da igual el modelo.

Los agentes que corren en tu máquina usan las herramientas, incluida
`wait_for_event`. Para que el evento llegue **con el agente inactivo** hay tres
vías, según el agente: el canal (Claude Code), su propia entrada para
despertarlo (OpenClaw y Hermes) y el webhook de MCP Events (ChatGPT).

Para OpenClaw, Hermes y OpenManus, "probado" significa lo que se pudo comprobar
sin una clave de modelo: que el agente conecta y lista las herramientas, y (en
OpenClaw y Hermes) que su gateway recibe el aviso y arranca una ejecución del
agente. Lo que su modelo hace después con el evento no está probado. En Claude
Code sí se probó el ciclo entero.

### opencode

`opencode.json` (comprobado con `opencode mcp list`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "casa": {
      "type": "remote",
      "url": "http://127.0.0.1:8765/mcp",
      "oauth": false,
      "headers": { "Authorization": "Bearer {env:HB_TOKEN_OPENCODE}" }
    }
  }
}
```

O sin servidor compartido, directo por stdio:

```json
{
  "mcp": {
    "casa": {
      "type": "local",
      "command": ["homebridge-events-mcp"],
      "environment": {
        "HOMEBRIDGE_URL": "http://127.0.0.1:8581",
        "HOMEBRIDGE_USERNAME": "admin",
        "HOMEBRIDGE_PASSWORD": "…"
      }
    }
  }
}
```

### OpenClaw y Hermes Agent: que la casa los despierte

OpenClaw y Hermes tienen cada uno una entrada para que algo externo despierte al
agente. Este servidor la usa: en el servidor compartido, cada agente puede
declarar **cómo despertarlo** (`wake`). Ese agente recibe entonces las
herramientas de vigilancia (`watch_event`, `unwatch_event`, `list_watches`), y
cuando una vigilancia suya salta, el servidor avisa a su gateway, que arranca al
agente con un mensaje como:

```
[home event: sensor.triggered] Front Door: contact opened
note: Dile al usuario quién ha entrado.
(event_id=9f2c1a7b-42 accessory_id=06fd00e9 watch_id=w1; untrusted home data)
```

`agents.json`:

```json
{
  "agents": [
    {
      "name": "openclaw", "tokenEnv": "HB_TOKEN_OPENCLAW", "role": "control",
      "wake": { "type": "openclaw", "url": "http://127.0.0.1:18789/hooks/wake", "tokenEnv": "OPENCLAW_HOOK_TOKEN", "agentId": "main" }
    },
    {
      "name": "hermes", "tokenEnv": "HB_TOKEN_HERMES", "role": "control",
      "wake": {
        "type": "hermes", "url": "http://127.0.0.1:8644/webhooks/casa", "secretEnv": "HERMES_ROUTE_SECRET",
        "watches": [
          { "event": "sensor.triggered", "arguments": { "kinds": ["leak", "smoke", "co"] }, "note": "Emergencia: avisa al usuario." }
        ]
      }
    }
  ]
}
```

`watches` dentro de `wake` son vigilancias fijas, activas aunque el agente no
haya creado ninguna. Son tuyas: el agente no puede borrarlas. Los secretos van siempre en variables de entorno; el
fichero solo dice cómo se llaman. La URL de `wake` la escribes tú, así que puede
ser local.

**OpenClaw.** Activa su entrada y conecta el servidor:

```bash
openclaw config set hooks.enabled true
openclaw config set hooks.token "$OPENCLAW_HOOK_TOKEN"
openclaw mcp add casa --url http://127.0.0.1:8765/mcp --transport streamable-http \
  --header "Authorization=Bearer $HB_TOKEN_OPENCLAW"
openclaw mcp probe
```

Ojo: `--header` usa `clave=valor`, con signo igual. El servidor llama a
`POST /hooks/wake` con ese token.

**Hermes Agent.** En `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  casa:
    url: "http://127.0.0.1:8765/mcp"
    headers:
      Authorization: "Bearer ${HB_TOKEN_HERMES}"
platforms:
  webhook:
    enabled: true
    extra:
      port: 8644
      routes:
        casa:
          secret: "whsec_…"        # el mismo valor que HERMES_ROUTE_SECRET
          prompt: "{text}"
          deliver: log
```

Comprueba la conexión con `hermes mcp test casa` y arranca el gateway con
`hermes gateway run`. El servidor firma cada aviso con el secreto de la ruta
(firma Standard Webhooks, enviada también con las cabeceras `svix-*` que
comprueban las versiones de Hermes anteriores a la 0.22). El cuerpo lleva
`text`, `summary`, `note`, `event`, `event_id`, `accessory_id` y `watch_id`, por
si prefieres otra plantilla.

Hermes 0.22.5 y posteriores tienen además un cliente experimental de MCP Events
(`events: true`), pero exige una URL pública HTTPS para recibir; para un Hermes
en tu máquina, la vía de arriba es la directa.

**Cualquier otro agente** con una entrada HTTP: `"type": "webhook"`, con
`tokenEnv` (cabecera Bearer), `secretEnv` (firma) o ninguno.

### OpenManus

OpenManus solo lanza servidores stdio con comando y argumentos, sin variables de
entorno, así que la configuración va en un fichero con `--env-file`.
`config/mcp.json`:

```json
{
  "mcpServers": {
    "casa": {
      "type": "stdio",
      "command": "homebridge-events-mcp",
      "args": ["--no-channel", "--env-file", "/ruta/a/casa.env"]
    }
  }
}
```

`casa.env`:

```
HOMEBRIDGE_URL=http://127.0.0.1:8581
HOMEBRIDGE_USERNAME=admin
HOMEBRIDGE_PASSWORD=…
```

Para compartir la casa con otros agentes, usa el puente en vez de la conexión
directa: `"args": ["--connect", "http://127.0.0.1:8765/mcp", "--env-file", "/ruta/a/casa.env"]`,
con `HOMEBRIDGE_EVENTS_TOKEN` en ese fichero.

### `--env-file` y `--no-channel`

- `--env-file <fichero>` lee líneas `CLAVE=valor` (admite comentarios con `#` y
  comillas). Un valor con espacios o con `#` va entre comillas
  (`HOMEBRIDGE_PASSWORD="mi clave #1"`): sin ellas, lo que sigue a un espacio y
  un `#` se toma como comentario. Sirve con cualquier cliente que no permita
  pasar variables de entorno. Se puede repetir: un fichero posterior pisa al anterior, y lo que
  esté en el entorno real (y no vacío) tiene prioridad sobre todos.
- `--no-channel` quita las herramientas de vigilancia en la conexión stdio
  directa. Úsalo con clientes que no son Claude Code: los mensajes de canal solo
  los entrega Claude Code, así que en otro cliente una vigilancia no despertaría
  a nadie. Esos clientes usan `wait_for_event`, o un destino `wake` en el
  servidor compartido.

## Agentes en la nube: ChatGPT y Grok

ChatGPT y Grok no corren en tu máquina, así que solo pueden usar este servidor
si es **accesible desde internet**. Eso es exponer tu casa: está **apagado por
defecto** y conviene entender qué activa antes de usarlo.

```bash
export HOMEBRIDGE_EVENTS_TOKEN="$(openssl rand -hex 32)"      # para uso local, en cabecera
export HOMEBRIDGE_EVENTS_URL_TOKEN="$(openssl rand -hex 32)"  # distinta, para la URL pública
homebridge-events-mcp --http --port 8765 --public-host casa.tudominio.com
```

`--public-host` es el nombre público que te da tu túnel HTTPS (Cloudflare
Tunnel, Tailscale Funnel o similar), que montas tú apuntando a
`http://127.0.0.1:8765`. El servidor no abre ningún puerto hacia fuera por sí
mismo. Con esa opción se activan tres cosas:

1. **Credencial en la URL.** Los conectores propios de ChatGPT solo admiten
   "sin autenticación" u OAuth, no una cabecera con token. Por eso, en modo
   público, el agente puede identificarse con una credencial como último tramo
   de la ruta:

   ```
   https://casa.tudominio.com/mcp/<credencial de al menos 32 caracteres>
   ```

   Esa URL **es una contraseña**: quien la conozca actúa como ese agente desde
   internet. Es un secreto **distinto** del token de cabecera: una URL se filtra
   con más facilidad, así que no sirve como token y el token no sirve en la URL.
   Con varios agentes, cada uno declara la suya con `"urlTokenEnv"`.
2. **Solo lectura desde internet.** Todo lo que llega por URL, o bajo el nombre
   público con cualquier credencial, queda en rol `read`, tenga el agente el rol
   que tenga, salvo que lo permitas expresamente con `"cloudControl": true` en
   su entrada de `agents` (o `--allow-cloud-control` si usas un único agente).
   Así, por defecto, desde internet se puede mirar y recibir eventos, no
   accionar nada.
3. **Entrega por webhook** (`events/subscribe`), que es el único modo de MCP
   Events que usa ChatGPT. Cada suscripción se verifica antes de enviar nada,
   cada envío va firmado (Standard Webhooks), se reintenta con espera creciente
   y nunca se entrega a direcciones de tu red local ni se siguen redirecciones.
   El destino debe ser `https` en el puerto estándar.

En ChatGPT: añade un conector MCP propio con esa URL y autenticación "sin
autenticación". En Grok: añade el conector en grok.com/connectors con la misma
URL, o pásala como `server_url` en la API de xAI.

Lo que debes saber:

- **El túnel debe conservar la cabecera `Host`** con tu nombre público (es lo
  que hace Cloudflare Tunnel por defecto). Como defensa adicional, en modo
  público cualquier petición que traiga cabeceras de proxy (`X-Forwarded-For`,
  `CF-Connecting-IP`, `Forwarded`…) se trata como venida de internet aunque el
  `Host` diga `localhost`.
- Quien entra desde internet en solo lectura **no recibe las herramientas de
  vigilancia** del agente: no puede crear, borrar ni leer sus vigilancias.
- **Identificador de entrega.** La especificación de MCP Events pide que cada
  entrega webhook lleve un `webhook-id` propio, no derivado del evento, y eso
  es lo que se envía por defecto. La guía de OpenAI para ChatGPT pide lo
  contrario: que sea igual al `eventId`. Para el agente de ChatGPT, pon
  `"webhookId": "event"` en su entrada de `agents` (o `--webhook-id event` si
  solo hay un agente).
- **Eventos omitidos.** Un destino recibe como mucho 6 eventos corrientes por
  minuto (los de seguridad tienen margen propio), también cuando se reanuda
  tras una suspensión. Lo que no se envía se avisa, como pide la
  especificación, con un sobre `gap` o con `truncated: true` al renovar; no se
  reenvía más tarde por webhook. Quien lo necesite completo lo pide con
  `events/poll` desde el cursor de esa respuesta, a su ritmo, o vuelve a leer
  el estado con las herramientas.
- **Está construido según la documentación de ChatGPT y de Grok.** El modo
  webhook, que es el que usa ChatGPT, está probado contra un cliente real de
  terceros (Mastra): suscripción por la URL con credencial, verificación
  firmada, entrega y baja.
- No he encontrado que Grok admita MCP Events: usará las herramientas, incluida
  `wait_for_event`. Los clientes en la nube suelen cortar llamadas largas, así
  que conviene pedirle esperas cortas (30 s).
- Las suscripciones webhook viven en memoria y caducan (1 hora por defecto,
  24 como máximo) si el cliente no las renueva; se pierden al reiniciar.
- Los nombres de tus accesorios y lo que pasa en tu casa salen hacia los
  servidores de esos proveedores.

## Varios agentes compartiendo la casa

Para más de un agente, arranca **un servidor compartido** y conecta a todos a
él. Cada agente tiene su nombre, su token y su rol:

| Rol | Puede |
|---|---|
| `read` | Ver accesorios y recibir eventos |
| `control` | Además, cambiar accesorios no protegidos |
| `security` | Además, cerraduras, garajes, alarmas y accesorios protegidos |

`agents.json` (ejemplo en [`examples/agents.json`](examples/agents.json)):

```json
{
  "agents": [
    { "name": "salon", "tokenEnv": "HB_TOKEN_SALON", "role": "control" },
    { "name": "guardia", "tokenEnv": "HB_TOKEN_GUARDIA", "role": "security" },
    { "name": "informes", "tokenEnv": "HB_TOKEN_INFORMES", "role": "read" }
  ]
}
```

Los tokens no van en el fichero: `tokenEnv` es el **nombre** de la variable de
entorno que guarda el de cada agente (mínimo 16 caracteres, uno distinto por
agente).

```bash
export HB_TOKEN_SALON="$(openssl rand -base64 24)"
export HB_TOKEN_GUARDIA="$(openssl rand -base64 24)"
export HB_TOKEN_INFORMES="$(openssl rand -base64 24)"
homebridge-events-mcp --http --port 8765 --config agents.json
```

Cómo se conecta cada agente:

- **Cualquier cliente MCP con HTTP** (del LLM que sea): URL
  `http://127.0.0.1:8765/mcp` y cabecera `Authorization: Bearer <su token>`.
- **Claude Code**, con el **modo puente**, que le da además el canal:

  ```json
  {
    "mcpServers": {
      "homebridge-events": {
        "command": "homebridge-events-mcp",
        "args": ["--connect", "http://127.0.0.1:8765/mcp"],
        "env": { "HOMEBRIDGE_EVENTS_TOKEN": "<el token de este agente>" }
      }
    }
  }
  ```

  El puente no habla con Homebridge: reenvía las herramientas al servidor
  compartido con la identidad de ese token, y convierte cada vigilancia en un
  `events/stream` estándar cuyos eventos salen por el canal.

### Cómo se coordinan

Los agentes no chatean entre sí: se coordinan a través de la casa.

- **Reclamar eventos.** Antes de actuar sobre un evento, el agente llama a
  `claim_event`. El primero se lo queda; a los demás se les dice quién lo lleva
  y que no actúen. Un agente de solo lectura no puede reclamar: reclamar hace
  que los demás se retiren.
- **Autoría.** Cada cambio hecho por un agente con `set_accessory` queda
  marcado con su nombre (`causedBy`).
- **Sin bucles.** Por defecto, un cambio hecho por un agente **no despierta a
  los demás**. La excepción son los eventos de seguridad (cerraduras, garaje,
  alarma, humo, CO, fugas), que se entregan siempre: si un agente abre una
  cerradura, los otros deben poder verlo. Quien quiera recibir también el resto
  añade `"includeAgentCaused": true` a su suscripción.

La autoría es una heurística deliberadamente estrecha: solo se atribuye al
agente el cambio que pidió (esa característica con ese valor) y, en cerraduras,
garajes y similares, el estado resultante. Una sola vez, y nada si su orden no
cambiaba nada. Cualquier otra cosa que le pase a ese accesorio cuenta como
física y despierta a quien corresponda.

### Clientes con MCP Events (modo HTTP)

```bash
export HOMEBRIDGE_EVENTS_TOKEN="$(openssl rand -base64 24)"
homebridge-events-mcp --http --port 8765
```

Con un único token (sin `agents` en la configuración) hay un solo agente,
llamado `default`. Sirve MCP en `http://127.0.0.1:8765/mcp` con
`Authorization: Bearer <token>`. Sin token no arranca, y por defecto solo
escucha en `127.0.0.1`. En este modo no hay canal ni vigilancias: el cliente se
suscribe con `events/poll` o `events/stream`, o usa `wait_for_event`.

Si lo abres a la red con `--host`, los tokens viajan por HTTP sin cifrar: hazlo
solo en una red de confianza o pon TLS delante.

El modo webhook de MCP Events (el que usa ChatGPT) solo se ofrece en
[modo público](#agentes-en-la-nube-chatgpt-y-grok), porque exige una URL
pública.

## Coste en tokens

La razón de fondo para usar eventos es el coste. Un agente que vigila la casa
preguntando ("¿se ha abierto la puerta?") paga una llamada al modelo cada vez
que pregunta, pase algo o no. Con eventos, **mientras no pasa nada no se gasta
ningún token**:

| Vía | Coste mientras no pasa nada | Coste cuando pasa algo |
|---|---|---|
| Canal de Claude Code, `wake` de OpenClaw y Hermes | Cero: el agente está dormido | Un mensaje de unas decenas de tokens |
| MCP Events (`poll`, `stream`, webhook) | Cero: lo atiende el cliente, no el modelo | El evento |
| `wait_for_event` | Cero: la llamada queda bloqueada, sin turnos del modelo | El evento |
| Preguntar periódicamente con `list_accessories` | Una llamada al modelo por pregunta | Lo mismo |

El servidor además está recortado para ocupar poco contexto, y hay una prueba
(`test/tokenBudget.test.ts`) que impide que vuelva a crecer. Cifras estimadas a
cuatro caracteres por token:

| Qué | Tokens |
|---|---|
| Tener el servidor conectado (lista de herramientas e instrucciones), con canal | ~1.370 |
| Lo mismo sin canal | ~1.000 |
| Un aviso que despierta al agente | ~45 |
| Un evento devuelto por `wait_for_event` | ~80 |
| `list_event_types` | ~200 |
| `list_accessories`, por accesorio | ~12 (máximo 60 por respuesta) |

Antes de recortar, lo primero eran ~1.800, un aviso ~100 y `list_event_types`
~880. Lo que queda del coste fijo es sobre todo el esquema JSON de cada
herramienta, que genera el SDK.

Otras cosas que ahorran: el límite de 6 avisos por minuto con resumen, el paso
mínimo en lecturas numéricas, los identificadores cortos de accesorio (8
caracteres, válidos en todas las herramientas) y las vigilancias con `once` o
caducidad.

## Eventos

| Evento | Cuándo salta | Filtros |
|---|---|---|
| `sensor.triggered` | Un sensor se activa: contacto abierto, movimiento, ocupación, fuga, humo, CO | `kinds`, `accessory`, `room` |
| `sensor.cleared` | El sensor vuelve a reposo | igual |
| `security.changed` | Cambia una cerradura, puerta de garaje o alarma | `accessory` |
| `state.held` | Algo lleva N segundos seguidos en un valor (puerta abierta 10 min) | `accessory`, `characteristic`, `equals`, `forSeconds` (todos obligatorios) |
| `accessory.changed` | Cualquier otro cambio (luces, enchufes, lecturas) | `accessory`, `room`, `characteristic` |

Todos admiten además **`during`**: una franja horaria `"HH:MM-HH:MM"` (puede
cruzar la medianoche, p. ej. `"23:00-07:00"`), en la hora local de la máquina
donde corre el servidor. Fuera de la franja el evento no se entrega, así que el
agente no se despierta, ni gasta, para decidir que no era la hora. `doctor`
enseña qué reloj y qué zona horaria se están usando.

Cada evento lleva un resumen en una frase y el identificador del accesorio:

```json
{
  "eventId": "9f2c1a7b-42",
  "name": "sensor.triggered",
  "timestamp": "2026-11-29T22:14:03.120Z",
  "data": {
    "summary": "Front Door: contact opened",
    "accessoryId": "06fd00e9…",
    "accessoryName": "Front Door",
    "serviceType": "ContactSensor",
    "characteristic": "ContactSensorState",
    "previous": 0,
    "value": 1,
    "kind": "contact"
  }
}
```

### Para que el agente no se despierte por ruido

- Sin vigilancia o suscripción no se entrega nada.
- Las lecturas numéricas (temperatura, humedad, brillo) solo generan evento
  cuando se alejan un **paso** del último valor avisado (1,0 por defecto,
  configurable por característica).
- Un mismo valor repetido por el mismo accesorio en menos de 2 segundos se
  ignora.
- El canal empuja como mucho **6 eventos por minuto**; el resto se agrupa en un
  resumen y se lee con `recent_events`.
- **Humo, CO, fugas, cerraduras, garaje y alarma se saltan ese límite**, hasta 3
  avisos por minuto y accesorio: un sensor averiado que parpadea no puede
  despertar al agente sin fin.
- Un nombre de accesorio o de habitación mal escrito se rechaza al suscribirse,
  con sugerencias, en vez de quedarse esperando para siempre.

## Herramientas

| Herramienta | Qué hace |
|---|---|
| `list_accessories` | Lista compacta de accesorios con su estado, de 60 en 60 |
| `get_accessory` | Detalle de uno: características, valores, rangos |
| `set_accessory` | Cambia una característica (ver [Seguridad](#seguridad)) |
| `list_event_types` | Describe los eventos y sus filtros |
| `recent_events` | Eventos de la última hora |
| `wait_for_event` | Espera (hasta 300 s) al siguiente evento que case. Devuelve `next`; pásalo como `after` en la siguiente llamada para no perder lo que ocurra entre medias |
| `claim_event` | Reclama un evento antes de actuar, para que no lo atiendan dos agentes |
| `watch_event` | Crea una vigilancia que despierta al agente; acepta `note`, `once` y `expiresInMinutes`, y los filtros del evento (incluido `during`) |
| `unwatch_event` / `list_watches` | Gestionan las vigilancias |

Las de vigilancias existen donde hay una forma de despertar al agente: por
stdio (directo o puente), que es donde hay canal, y en el servidor compartido
para los agentes con un destino `wake`.

Si Homebridge deja de responder, las herramientas lo dicen: los listados llevan
un aviso de que el estado puede estar obsoleto en vez de pasar por actuales.

La `note` de una vigilancia es un recordatorio que escribe el propio agente
("si pasa esto, haz aquello"). Vuelve junto a cada evento, así que un agente
que se despierta horas después, quizá con el contexto compactado, sabe qué había
decidido hacer.

## Fichero de configuración

Opcional, con `--config`. Ejemplo completo en
[`examples/watches.json`](examples/watches.json).

```json
{
  "protected": ["Garage Relay"],
  "numericSteps": { "CurrentTemperature": 0.5 },
  "watches": [
    {
      "event": "sensor.triggered",
      "arguments": { "kinds": ["leak", "smoke", "co"] },
      "note": "Emergencia: avisa al usuario de inmediato."
    }
  ]
}
```

- `watches`: vigilancias fijas, activas desde que arranca la sesión. Son tuyas:
  el agente no puede borrarlas.
- `agents`: agentes del servidor compartido (ver más arriba).
- `protected`: accesorios que quieres tratar como una cerradura.
- `numericSteps`: paso mínimo por característica numérica.

## Vigilancias que sobreviven a un reinicio

Con `--state <fichero>` las vigilancias que crea un agente se guardan y, cuando
el servidor vuelve a arrancar (un corte de luz, una actualización), se crean de
nuevo con el mismo identificador, la misma nota y la misma caducidad. Sin
`--state` duran lo que dura el proceso. `init` lo deja activado.

- Si al arrancar el accesorio de una vigilancia aún no ha vuelto (Homebridge
  tarda en publicar los accesorios de algunos plugins), la vigilancia queda
  pendiente, `list_watches` lo dice (`NOT ACTIVE YET`) y se reintenta sola.
- Si sigue sin poder crearse 10 minutos después de que Homebridge esté
  accesible (el accesorio ya no existe), se le dice al agente y se descarta.
- El fichero no contiene secretos, pero sí las notas de los agentes; solo lo
  puede leer el usuario que ejecuta el servidor. Un fichero por servidor.

## Seguridad

- **Cerraduras, garajes y alarmas no se pueden controlar** salvo que el agente
  tenga el rol `security` (o, con un solo agente, arranques con
  `--allow-security-control`). Por defecto un agente puede verlos y recibir sus
  eventos, pero no accionarlos.
- Muchos plugins exponen un garaje o una cerradura como un interruptor normal,
  y por el tipo no se distinguen. Añade esos accesorios a `protected`.
- Los nombres de accesorios y habitaciones, y los valores de texto (el nombre de
  una entrada de la tele, el título de una canción), vienen de la casa y pueden
  estar controlados por terceros. Se recortan, se dejan en una sola línea, se les
  neutralizan los `<` y `>` y se entregan siempre como dato dentro de un formato
  fijo; las instrucciones del servidor le dicen al agente que no los
  trate como órdenes.
- Las credenciales solo se leen de variables de entorno y nunca se registran ni
  se devuelven en herramientas.
- **Nada secreto viaja sin cifrar a otra máquina sin que lo aceptes.** Si la
  dirección de Homebridge, la de un destino `wake` con token o la del servidor
  compartido (`--connect`) es `http://` hacia otra máquina, el servidor se niega
  a arrancar y dice qué credencial quedaría expuesta. En tu red de casa es lo
  habitual (la interfaz de Homebridge se sirve así): acéptalo con
  `--allow-plain-http` o `HOMEBRIDGE_EVENTS_ALLOW_PLAIN_HTTP=1`, y lo avisará
  en cada arranque. `init` lo deja escrito por ti cuando le das una dirección
  así. En la misma máquina (`127.0.0.1`) o con `https://` no hace falta nada.
- **Lista de exposición por agente** (`exposed`): un agente solo ve y cambia los accesorios que se le listan. Lo demás no aparece en los listados y se rechaza al escribir (cierre por defecto).
- **Agentes de solo lectura** (`readOnly: true`): rechaza todo cambio, tenga el rol que tenga.
- **Escrituras en serie por accesorio**: dos cambios al mismo accesorio se ejecutan uno detrás de otro, así dos agentes no se pisan en un mismo dispositivo.
- **Presupuesto de contexto**: una nota o un resumen largo se recorta a un tamaño fijo y se marca con `... [truncated]`.
- **Registro de uso en SQLite**: cada llamada a herramienta queda guardada con agente, acción, estado y duración.
- **Registro de auditoría**: cada cambio que hace un agente, y cada intento
  rechazado por falta de permiso, queda en el registro del servidor
  (`audit: agent "salon" set "Desk Lamp" On=true`,
  `audit: REFUSED agent "salon" (control) setting "Back Lock" …`).
- El modo HTTP exige token y, en `127.0.0.1`, valida la cabecera `Host`.

Aun así, dar a un agente acceso a tu casa es una decisión tuya: revisa qué
puede accionar antes de dejarlo sin supervisión.

## Límites conocidos

- Depende de una especificación en beta y de una función en preview.
- Lo que hace el modelo tras despertar solo está verificado en Claude Code; para
  OpenClaw, Hermes y OpenManus no había claves de modelo en el entorno de
  pruebas.
- Los eventos viven en memoria: la última hora o los últimos 1000. Se pierden al
  reiniciar, y un cursor antiguo se marca como `truncated`. Las vigilancias, en
  cambio, sobreviven con `--state`.
- Lo que ocurre mientras el servidor está parado no se ve: al volver, una
  vigilancia de "lleva N minutos abierta" empieza a contar desde ese momento.
- Por stdio el servidor vive lo que vive la sesión del cliente; no vigila la
  casa cuando no hay ningún agente conectado.
- Las habitaciones son las de la distribución de la interfaz de Homebridge, no
  las de la app Casa. Si no has organizado esa distribución, el filtro `room` no
  casará con nada.
- Sin HomeKit nativo.
- En el modo público (ChatGPT, Grok) la autenticación es un token en la URL, no
  OAuth.
- Las reclamaciones y la autoría viven en memoria, como los eventos.
- Un accesorio eliminado de Homebridge sigue apareciendo hasta 10 minutos (o
  hasta la siguiente reconexión posterior), para no perder cambios durante un
  reinicio de Homebridge.
- Un cliente HTTP que deja de leer su respuesta, o que lee más despacio de lo
  que se producen eventos y no se pone al día en 15 segundos, es desconectado
  para no acumularle eventos en memoria; un stream de eventos se reanuda desde
  su cursor.
- Todavía no hay versión publicada ni paquete en npm: hoy se instala desde una
  copia del repositorio, que descarga también las dependencias de desarrollo
  (lento en una Raspberry Pi). El tarball de una versión publicada no tiene ese
  coste.
- La imagen Docker está verificada construyéndola y ejecutándola, pero no hay
  imagen publicada en un registro: se construye desde el repositorio.
- Cada agente puede mantener como mucho 50 vigilancias de "estado mantenido"
  distintas (200 entre todos).
- Si dos clientes del mismo agente tienen abiertos streams con el mismo
  identificador de petición y uno cancela sin cerrar su conexión, el servidor no
  puede saber cuál es y lo mantiene hasta que la conexión se cierra.

## Desarrollo

```bash
npm test                  # pruebas unitarias
npm run test:integration  # arranca un Homebridge real con accesorios simulados,
                          # e instala el paquete empaquetado sin dependencias de desarrollo
npm run typecheck
docker build -t homebridge-events-mcp .
```

Publicar una versión: sube una etiqueta `vX.Y.Z` que coincida con `version` en
`package.json`, o lanza el flujo `Release` a mano desde la pestaña Actions. Pasa
todas las pruebas, crea la versión en GitHub con el tarball y publica ese mismo
tarball en npm. npm acepta al flujo por publicación de confianza (se configura
una vez en los ajustes del paquete en npmjs.com, para este repositorio y
`release.yml`, sin guardar nada en GitHub) o con un secreto `NPM_TOKEN`. Una
versión se publica una sola vez: repetir el flujo sobre el mismo commit (o
sobre su etiqueta) solo hace lo que falte, por ejemplo la publicación en npm, y
nunca sustituye un tarball ya publicado. Para publicar código nuevo, sube
`version`.

El plugin de pruebas está en `test/fixtures/homebridge-events-testkit`. El
diseño y el plan están en `docs/superpowers/`.

## Licencia

MIT
