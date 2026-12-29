# ServerPulse

Panel de monitoreo autoalojado para **serverone**. Muestra en una sola página el estado de CPU, memoria, discos y uptime; la salud de los servicios locales; los contenedores Docker (con reinicio asistido) y los últimos resultados de `backup.log`.

- Backend en Rust (axum + tokio + sysinfo + reqwest) con un único binario.
- Frontend sin CDN ni dependencias en tiempo de ejecución: HTML, JS, CSS y SVG incrustados en el binario.
- Autenticación opcional mediante PIN y cookie de sesión.
- Listo para desplegar con Docker Compose usando un proxy restringido para el socket de Docker.

## Inicio rápido

Requisitos en serverone: Docker + plugin `docker compose`, `/home/admin1/backup.log` (puede estar vacío) y el disco externo montado en `/mnt/disco_externo`.

```bash
cp .env.example .env
chmod 600 .env
# Editá .env y definí DASHBOARD_PIN
# Revisá servicios.json y ajustá puertos/descripciones si hace falta

docker compose up -d --build
docker compose logs -f serverpulse
```

Abrí `http://192.168.1.200:3010` (o `http://100.126.141.101:3010` desde Tailscale). El contenedor se publica en el puerto **3010** del host y escucha en el **3000** interno.

El `Dockerfile` compila el backend en una etapa Rust y solo copia el binario a una imagen Alpine mínima. `docker-compose.yml` monta:

| Origen en serverone | Destino en el contenedor | Modo |
| --- | --- | --- |
| `./services.json` | `/app/services.json` | solo lectura |
| `/home/admin1/backup.log` | `/host/backup.log` | solo lectura |
| `/` | `/hostfs` | solo lectura, propagación `rslave` |
| `/var/run/docker.sock` | `/var/run/docker.sock` (contenedor `dockerproxy`) | solo lectura |

El contenedor `serverpulse` corre sin privilegios, con `read_only: true`, `cap_drop: ALL`, `no-new-privileges` y un `tmpfs` para `/tmp`. El socket de Docker solo lo ve `dockerproxy`, que únicamente permite listar/inspeccionar contenedores y reiniciarlos (`CONTAINERS=1`, `POST=1`, `ALLOW_RESTARTS=1`); no publica puertos y no puede crear, borrar ni ejecutar contenedores.

## Variables de entorno

| Variable | Por defecto | Descripción |
| --- | --- | --- |
| `PORT` | `3000` | Puerto de escucha dentro del contenedor. |
| `BIND_ADDR` | `0.0.0.0` | Interfaz de escucha. |
| `DASHBOARD_PIN` | vacío | PIN de acceso. Si está vacío, el panel no pide autenticación. Se recomienda definirlo siempre. |
| `SESSION_TTL_HOURS` | `12` | Validez de la sesión en horas (1–8760). |
| `COOKIE_SECURE` | `false` | Poner en `true` si el panel se sirve por HTTPS (por ejemplo, detrás de Nginx Proxy Manager). |
| `DOCKER_PROXY_URL` | `http://dockerproxy:2375` | URL del proxy Docker. |
| `PROTECTED_CONTAINERS` | `serverone-monitor,dockerproxy` | Contenedores que el panel no permite reiniciar (separados por coma). |
| `SERVICES_FILE` | `./services.json` | Ruta del archivo de servicios. |
| `BACKUP_LOG_PATH` | `/host/backup.log` | Ruta del log de backups. |
| `BACKUP_LOG_LINES` | `10` | Cantidad máxima de entradas del historial (1–200). |
| `HOST_ROOT` | vacío | Prefijo del sistema de archivos del host montado (en Compose, `/hostfs`). |
| `INTERNAL_DISK_PATH` | `/` | Punto de montaje del disco interno. |
| `EXTERNAL_DISK_PATH` | `/mnt/disco_externo` | Punto de montaje del disco externo. |
| `SERVICE_CHECK_INTERVAL_SECONDS` | `10` | Cada cuánto se sondean los `health_url` (2–3600). |
| `SERVICE_CHECK_TIMEOUT_MS` | `2000` | Timeout de cada health check (100–30000 ms). |
| `LAN_IP` | autodetectada | IP de LAN que se muestra en la cabecera. |
| `TAILSCALE_IP` | autodetectada | IP de Tailscale que se muestra en la cabecera. |
| `RUST_LOG` | `info,serverpulse=info` | Nivel de logs de `tracing-subscriber`. |

`HOST_ROOT` permite leer `/hostfs/proc` y `/hostfs/mnt/disco_externo` sin depender del namespace del contenedor. Si no se define, se usan las rutas locales del proceso.

## `services.json`

Es un arreglo JSON con hasta 64 servicios. Se recarga en cada ciclo de health checks; si queda inválido se conserva la última configuración válida y se muestra un aviso en el panel.

```json
[
  {
    "id": "immich",
    "name": "Immich",
    "description": "Fotos y videos autohospedados.",
    "url": "http://{host}:2283",
    "health_url": "http://host.docker.internal:2283/api/server/ping",
    "group": "Aplicaciones",
    "icon": "photo"
  }
]
```

| Campo | Obligatorio | Descripción |
| --- | --- | --- |
| `id` | sí | 1–64 caracteres alfanuméricos, `-` o `_`. Único. |
| `name` | sí | Hasta 80 caracteres. |
| `description` | no | Hasta 240 caracteres. |
| `url` | sí | URL `http`/`https` del enlace. Admite el placeholder `{host}`, que se reemplaza en el navegador por el hostname con el que se abrió el panel (LAN o Tailscale). |
| `health_url` | no | URL que sondea el backend. **No admite placeholders**; debe ser accesible desde el contenedor `serverpulse`. Si se omite, la tarjeta queda como “Sin monitoreo” y solo funciona como enlace. |
| `tls_skip_verify` | no | `true` para aceptar certificados TLS inválidos o autofirmados (por ejemplo, Crafty en `https://host.docker.internal:8443`). |
| `group` | no | Grupo visual; hasta 40 caracteres. Por defecto, “General”. |
| `icon` | no | Icono de la tarjeta (hasta 32 caracteres). Soportados: `photo`, `craft`, `server`, `container`, `box`, `globe`, `heartbeat`, `activity`, `shield`, `bell`, `scissors`, `generic`. Si no coincide, se usa la inicial del nombre. |

Notas importantes:

- En `health_url` usá `host.docker.internal` (el Compose agrega `extra_hosts: host.docker.internal:host-gateway`) para que el sondeo salga del contenedor hacia los puertos del host. `localhost` dentro del contenedor apunta a ServerPulse, no a serverone.
- En `url` usá `{host}` para que el mismo enlace funcione por LAN y por Tailscale.
- Estados de salud: cualquier respuesta HTTP menor a 500 cuenta como **Activo**; 5xx como **Degradado**; error de red o timeout como **Caído**. El panel refresca la interfaz cada 3 segundos y el backend sondea cada 10 segundos por defecto.

## `backup.log`

Cada línea válida tiene el formato:

```text
YYYY-MM-DD HH:MM:SS [OK|ERROR] mensaje
```

Ejemplo:

```text
2026-12-29 03:00:01 [OK] Backup completado (12.4 GiB).
2026-12-28 03:00:02 [ERROR] rsync falló: disco no montado
```

El backend lee solo los últimos 64 KiB del archivo, descarta líneas incompletas al inicio y muestra las últimas `BACKUP_LOG_LINES` entradas (la más reciente primero). El panel destaca el último resultado y lista el historial. Las líneas con formato inválido se ignoran.

## API y autenticación

Todas las rutas de datos requieren sesión si `DASHBOARD_PIN` está definido. La cookie es `HttpOnly`, `SameSite=Strict` y `Path=/`; `POST /api/auth/login` acepta `{"pin":"..."}` y aplica límite de intentos por IP (5 fallos por minuto, bloqueo temporal con `Retry-After`).

| Método y ruta | Descripción |
| --- | --- |
| `GET /healthz` | `200` si el sampler y el primer ciclo de servicios están listos; `503` si no. |
| `GET /api/auth/status` | `{ "pin_required": bool, "authenticated": bool }`. |
| `POST /api/auth/login` | Inicia sesión con `{ "pin": "..." }`. |
| `POST /api/auth/logout` | Cierra la sesión y borra la cookie. |
| `GET /api/system` | CPU, memoria, discos, uptime, hostname e IPs. |
| `GET /api/services` | Servicios configurados con su salud. |
| `GET /api/docker` | Contenedores visibles con estado y protección. |
| `POST /api/docker/{id}/restart` | Reinicia un contenedor no protegido. Requiere el header `X-Requested-With: serverpulse`. |
| `GET /api/backups` | Último resultado e historial de `backup.log`. |

Los errores usan el formato `{"error":{"code":"...","message":"..."}}`. Las respuestas llevan cabeceras estrictas (`Content-Security-Policy` sin inline scripts/styles, `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`).

## Desarrollo local

```bash
# Backend
source "$HOME/.cargo/env"
cargo check --all-targets
cargo test
cargo clippy --all-targets -- -D warnings
cargo fmt --check

# Frontend (Tailwind v4)
npm install
npm run build:css    # regenera static/app.css minificado
npm run watch:css    # modo desarrollo

# Binario de release
cargo build --release
```

El binario incrusta `static/index.html`, `static/app.js`, `static/app.css` y `static/favicon.svg` con `include_str!`. Si cambiás el frontend, ejecutá `npm run build:css` y volvé a compilar Rust. `static/app.css` se versiona para que la imagen Docker pueda compilarse sin Node.

Para ejecutar sin Docker hace falta un daemon Docker accesible en `DOCKER_PROXY_URL` o en `unix:///var/run/docker.sock` (no soportado por la configuración por defecto; usá Compose o un proxy TCP local). Ejemplo mínimo de variables para una prueba local:

```bash
PORT=3000 \
SERVICES_FILE=./services.json \
BACKUP_LOG_PATH=/ruta/a/backup.log \
DOCKER_PROXY_URL=http://127.0.0.1:2375 \
LAN_IP=192.168.1.200 \
RUST_LOG=debug,serverpulse=debug \
cargo run --release
```

## Seguridad y solución de problemas

- **PIN olvidado o expuesto**: cambiá `DASHBOARD_PIN` en `.env` y ejecutá `docker compose up -d`; las sesiones existentes dejan de ser válidas al reiniciar el proceso.
- **Crafty aparece caído**: verificá que `tls_skip_verify` sea `true` y que el health check use `https://host.docker.internal:8443/`. Si Crafty solo escucha en una interfaz concreta, ajustá el health check a una IP/puerto alcanzable desde el contenedor.
- **“No se pudieron obtener los contenedores”**: revisá `docker compose logs dockerproxy` y que el socket sea accesible. El proxy solo necesita `CONTAINERS`, `POST` y `ALLOW_RESTARTS`.
- **El disco externo figura como “No montado”**: comprobá que `/mnt/disco_externo` esté montado en el host y que el bind de `/` tenga propagación `rslave` (Docker Desktop no aplica en serverone Linux). El panel busca el montaje en `/hostfs/proc/1/mountinfo`.
- **Backups “No disponible”**: confirmá que `/home/admin1/backup.log` exista antes de levantar el contenedor; si el archivo no existe, Docker crea un directorio vacío en su lugar. Creá el archivo con `touch /home/admin1/backup.log` y recreá el contenedor si hace falta.
- **Logout no redirige tras reiniciar**: si el panel se publica por HTTPS, configurá `COOKIE_SECURE=true` y reiniciá; si no, dejalo en `false` para que la cookie funcione por HTTP en LAN/Tailscale.
- **No se puede reiniciar un contenedor**: los nombres en `PROTECTED_CONTAINERS` están bloqueados por diseño; el backend también rechaza IDs inválidos y valida la respuesta de Docker.
- **Imagen Docker**: los tags `rust:1.101-alpine3.25` y `alpine:3.25` deben existir en tu registro; si no, ajustá `Dockerfile` a los tags disponibles manteniendo la misma versión de Rust (se requiere Rust ≥ 1.88 por `edition = "2024"` y let-chains).

## Estructura

```text
src/
  main.rs        arranque, tracing y apagado ordenado
  lib.rs         AppState, router, handlers y cabeceras de seguridad
  auth.rs        PIN, sesiones, rate limit y middleware
  config.rs      configuración por variables de entorno
  system.rs      sampler sysinfo y detección de disco externo
  services.rs    carga y sondeo de services.json
  docker.rs      cliente del proxy Docker y validaciones
  backups.rs     lectura y parseo de backup.log
  error.rs       errores de inicialización y respuestas HTTP
static/
  index.html     estructura del panel
  input.css      fuente Tailwind v4 + estilos del panel
  app.css        CSS minificado generado (versionado)
  app.js         lógica de actualización, filtros y diálogo de reinicio
  favicon.svg    icono
services.json    configuración de servicios y health checks
Dockerfile       build multi-etapa Rust → Alpine
docker-compose.yml
.env.example
```
