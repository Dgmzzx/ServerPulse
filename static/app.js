"use strict";

const POLL_INTERVAL = 3000;
const HISTORY_LIMIT = 60;
const SPARK_WIDTH = 240;
const SPARK_HEIGHT = 56;
const SERVICE_ICON_MAP = {
  photo: "service-photo",
  craft: "service-craft",
  server: "server",
  container: "box",
  box: "box",
  globe: "globe",
  heartbeat: "service-heartbeat",
  activity: "service-heartbeat",
  shield: "service-shield",
  bell: "service-bell",
  scissors: "service-scissors",
  generic: "service-generic",
};
const CONTAINER_STATE_LABELS = {
  running: "Activo",
  exited: "Detenido",
  paused: "Pausado",
  restarting: "Reiniciando",
  created: "Creado",
  dead: "Caído",
  removing: "Eliminando",
  unknown: "Desconocido",
};
const CONTAINER_HEALTH_LABELS = {
  healthy: "Saludable",
  unhealthy: "Con fallos",
  starting: "Iniciando",
};

const state = {
  pinRequired: false,
  authenticated: false,
  epoch: 0,
  pollTimer: null,
  inFlight: false,
  bootRetryTimer: null,
  authReloading: false,
  pinBusy: false,
  bootAt: null,
  system: null,
  services: null,
  docker: null,
  backups: null,
  dockerUpdatedAt: null,
  errors: { system: null, services: null, docker: null, backups: null },
  history: { cpu: [], ram: [] },
  dockerFilter: "all",
  lastSync: null,
  signatures: { services: null, docker: null, backups: null },
  restart: { id: null, name: null, pending: false },
  toastTimer: null,
};

const numberFormat = new Intl.NumberFormat("es-AR", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const loadFormat = new Intl.NumberFormat("es-AR", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const bootDateFormat = new Intl.DateTimeFormat("es-AR", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const clockFormat = new Intl.DateTimeFormat("es-AR", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function $(id) {
  return document.getElementById(id);
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case "\"": return "&quot;";
      default: return "&#39;";
    }
  });
}

function icon(name) {
  return `<svg class="icon" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
}

function plural(count, singular, pluralForm) {
  return count === 1 ? singular : pluralForm;
}

function clampPercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.min(100, Math.max(0, number));
}

function fmtGib(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return `${numberFormat.format(number)} GiB`;
}

function fmtPercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return `${Math.round(clampPercent(number))}%`;
}

function fmtLoad(values) {
  if (!Array.isArray(values) || values.length < 3) return "—";
  return values.slice(0, 3).map((value) => {
    const number = Number(value);
    return Number.isFinite(number) ? loadFormat.format(number) : "—";
  }).join(" · ");
}

function fmtUptime(totalSeconds) {
  const total = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days > 0) return `${days} d ${hours} h ${minutes} min`;
  if (hours > 0) return `${hours} h ${minutes} min`;
  if (minutes > 0) return `${minutes} min ${seconds} s`;
  return `${seconds} s`;
}

function fmtBootDate(epochSeconds) {
  const seconds = Number(epochSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return "—";
  return bootDateFormat.format(new Date(seconds * 1000));
}

function fmtClock(date) {
  return clockFormat.format(date);
}

function fmtRelative(unixSeconds) {
  const seconds = Number(unixSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - Math.floor(seconds));
  if (diff < 5) return "hace instantes";
  if (diff < 60) return `hace ${diff} s`;
  if (diff < 3600) return `hace ${Math.floor(diff / 60)} min`;
  if (diff < 86400) return `hace ${Math.floor(diff / 3600)} h`;
  return `hace ${Math.floor(diff / 86400)} d`;
}

function toneForPercent(value, warn = 80, error = 92) {
  const number = clampPercent(value);
  if (number >= error) return "err";
  if (number >= warn) return "warn";
  return "ok";
}

function resolveServiceUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "#";
  const host = window.location.hostname || "serverone.local";
  const candidate = raw.trim().replace(/\{host\}/g, host);
  try {
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "#";
    return url.href;
  } catch {
    return "#";
  }
}

class ApiError extends Error {
  constructor(message, status = 0, code = "error") {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

async function apiFetch(path, options = {}) {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 7000;
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const headers = new Headers(options.headers || {});
  if (options.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  try {
    const response = await fetch(path, {
      method: options.method || "GET",
      headers,
      body: options.body,
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) {
      let message = `El servidor respondió con error HTTP ${response.status}.`;
      let code = "http_error";
      try {
        const payload = await response.json();
        if (payload && payload.error && typeof payload.error.message === "string") {
          message = payload.error.message;
          code = payload.error.code || code;
        }
      } catch {
        code = "http_error";
      }
      throw new ApiError(message, response.status, code);
    }
    return await response.json();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error && error.name === "AbortError") {
      throw new ApiError("La solicitud tardó demasiado. Revisá la conexión con serverone.", 0, "timeout");
    }
    throw new ApiError("No se pudo conectar con el servidor.", 0, "network");
  } finally {
    window.clearTimeout(timer);
  }
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below for browsers without Clipboard API permission.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.className = "sr-only";
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand("copy");
    area.remove();
    return copied;
  } catch {
    return false;
  }
}

function showToast(message, tone = "info") {
  const toast = $("toast");
  $("toast-text").textContent = message;
  toast.dataset.tone = tone;
  $("toast-icon").setAttribute("href", tone === "ok" ? "#i-check" : tone === "err" ? "#i-alert" : "#i-info");
  toast.hidden = false;
  window.clearTimeout(state.toastTimer);
  state.toastTimer = window.setTimeout(() => {
    toast.hidden = true;
  }, 3600);
}

function showPinError(message) {
  $("pin-error-text").textContent = message;
  $("pin-error").hidden = false;
  $("pin-input").setAttribute("aria-invalid", "true");
  const card = $("pin-card");
  card.classList.remove("is-error");
  void card.offsetWidth;
  card.classList.add("is-error");
  $("pin-input").focus();
  $("pin-input").select();
}

function hidePinError() {
  $("pin-error").hidden = true;
  $("pin-error-text").textContent = "";
  $("pin-input").removeAttribute("aria-invalid");
}

function showPinGate() {
  state.authenticated = false;
  state.epoch += 1;
  stopPolling();
  $("pin-gate").hidden = false;
  $("logout-btn").hidden = true;
  const shell = $("app-shell");
  shell.inert = true;
  shell.setAttribute("aria-hidden", "true");
  shell.setAttribute("aria-busy", "false");
  hidePinError();
  $("pin-input").value = "";
  window.requestAnimationFrame(() => $("pin-input").focus());
}

function unlockApp() {
  state.authenticated = true;
  $("pin-gate").hidden = true;
  const shell = $("app-shell");
  shell.inert = false;
  shell.removeAttribute("aria-hidden");
  shell.removeAttribute("aria-busy");
  $("logout-btn").hidden = !state.pinRequired;
  setOverallStatus("neutral", "Conectando…", "Esperando la primera actualización.");
}

function showBootError(message) {
  $("boot-error-text").textContent = message;
  $("boot-error").hidden = false;
  const shell = $("app-shell");
  shell.inert = false;
  shell.removeAttribute("aria-hidden");
  shell.removeAttribute("aria-busy");
}

function hideBootError() {
  $("boot-error").hidden = true;
}

function handleUnauthorized() {
  if (state.authReloading) return;
  state.authReloading = true;
  state.authenticated = false;
  state.epoch += 1;
  stopPolling();
  closeRestartDialog(true);
  window.location.reload();
}

async function bootstrap() {
  window.clearTimeout(state.bootRetryTimer);
  state.bootRetryTimer = null;
  try {
    const status = await apiFetch("/api/auth/status", { timeoutMs: 5000 });
    state.pinRequired = Boolean(status && status.pin_required);
    state.authenticated = Boolean(status && status.authenticated);
    hideBootError();
    if (state.pinRequired && !state.authenticated) {
      showPinGate();
      return;
    }
    unlockApp();
    startPolling();
  } catch (error) {
    showPinGate();
    $("pin-gate").hidden = true;
    showBootError(`${error.message} Reintentando automáticamente…`);
    state.bootRetryTimer = window.setTimeout(bootstrap, 4000);
  }
}

function stopPolling() {
  if (state.pollTimer !== null) {
    window.clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
}

function startPolling() {
  state.epoch += 1;
  const epoch = state.epoch;
  state.authenticated = true;
  stopPolling();
  pollTick(epoch);
}

function schedulePoll(epoch) {
  stopPolling();
  state.pollTimer = window.setTimeout(() => {
    state.pollTimer = null;
    pollTick(epoch);
  }, POLL_INTERVAL);
}

async function pollTick(epoch = state.epoch) {
  if (!state.authenticated || epoch !== state.epoch || document.hidden) return;
  if (state.inFlight) {
    schedulePoll(epoch);
    return;
  }
  state.inFlight = true;
  state.pollTimer = null;
  try {
    await pollAll(epoch);
  } finally {
    state.inFlight = false;
  }
  if (!state.authenticated || epoch !== state.epoch) return;
  if (!document.hidden) schedulePoll(epoch);
}

async function pollAll(epoch) {
  setSyncStatus("syncing", "Actualizando…");
  const endpoints = [
    ["system", "/api/system"],
    ["services", "/api/services"],
    ["docker", "/api/docker"],
    ["backups", "/api/backups"],
  ];
  const results = await Promise.allSettled(
    endpoints.map(([, path]) => apiFetch(path, { timeoutMs: 6500 })),
  );
  if (!state.authenticated || epoch !== state.epoch) return;

  const applyFns = {
    system: applySystem,
    services: applyServices,
    docker: applyDocker,
    backups: applyBackups,
  };
  let succeeded = 0;
  for (let index = 0; index < results.length; index += 1) {
    const [key] = endpoints[index];
    const result = results[index];
    if (result.status === "fulfilled") {
      try {
        state.errors[key] = null;
        applyFns[key](result.value);
        succeeded += 1;
      } catch {
        state.errors[key] = "La respuesta del servidor no tiene el formato esperado.";
        applyError(key);
      }
    } else {
      const error = result.reason;
      if (error instanceof ApiError && error.status === 401) {
        handleUnauthorized();
        return;
      }
      state.errors[key] = error instanceof Error ? error.message : "Error inesperado.";
      applyError(key);
    }
  }
  if (!state.authenticated || epoch !== state.epoch) return;
  updateSyncAfterPoll(results.length, succeeded);
  updateOverallStatus();
}

function setSyncStatus(mode, label) {
  $("sync-indicator").dataset.state = mode;
  $("sync-label").textContent = label;
  $("last-sync").textContent = state.lastSync ? `Última: ${fmtClock(state.lastSync)}` : "";
}

function updateSyncAfterPoll(total, succeeded) {
  const failed = total - succeeded;
  if (succeeded > 0) {
    state.lastSync = new Date();
  }
  if (failed === 0) {
    setSyncStatus("ok", "Datos actualizados");
  } else if (succeeded === 0) {
    setSyncStatus("error", "Sin conexión con el servidor");
  } else {
    setSyncStatus("error", "Actualización parcial");
  }
}

async function pollNow() {
  if (!state.authenticated) return;
  if (state.inFlight) return;
  stopPolling();
  await pollTick(state.epoch);
}

function setIpChip(chipId, valueId, ip, label) {
  const chip = $(chipId);
  const value = $(valueId);
  const clean = typeof ip === "string" ? ip.trim() : "";
  if (!clean) {
    chip.hidden = true;
    chip.dataset.copy = "";
    value.textContent = "";
    return;
  }
  value.textContent = clean;
  chip.dataset.copy = clean;
  chip.hidden = false;
  chip.title = `Copiar IP ${label} (${clean})`;
  chip.setAttribute("aria-label", `Copiar IP ${label} ${clean}`);
}

function updateSpark(sparkId, areaId, lineId, values, tone) {
  const spark = $(sparkId);
  const line = $(lineId);
  const area = $(areaId);
  const clean = Array.isArray(values) ? values.map(clampPercent) : [];
  const top = 6;
  const bottom = SPARK_HEIGHT - 1;
  const usable = bottom - top;

  let path = "";
  if (clean.length === 1) {
    const y = bottom - (clean[0] / 100) * usable;
    path = `M 0 ${y.toFixed(1)} L ${SPARK_WIDTH} ${y.toFixed(1)}`;
  } else if (clean.length > 1) {
    path = clean.map((value, index) => {
      const x = (index / (clean.length - 1)) * SPARK_WIDTH;
      const y = bottom - (value / 100) * usable;
      return `${index === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`;
    }).join(" ");
  }

  line.setAttribute("d", path);
  area.setAttribute("d", path ? `${path} L ${SPARK_WIDTH} ${bottom} L 0 ${bottom} Z` : "");
  spark.dataset.tone = tone;
}

function updateMeter(meterId, barId, percent, tone) {
  const meter = $(meterId);
  const bar = $(barId);
  const valid = Number.isFinite(percent);
  const value = valid ? clampPercent(percent) : 0;
  meter.dataset.tone = tone || "muted";
  meter.setAttribute("aria-valuenow", String(Math.round(value)));
  bar.style.width = `${value}%`;
}

function pushHistory(key, value) {
  const list = state.history[key];
  list.push(clampPercent(value));
  if (list.length > HISTORY_LIMIT) list.splice(0, list.length - HISTORY_LIMIT);
}

function applySystem(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || !snapshot.cpu || !snapshot.memory) {
    throw new Error("invalid system payload");
  }
  state.system = snapshot;
  const hostname = typeof snapshot.hostname === "string" && snapshot.hostname.trim()
    ? snapshot.hostname.trim()
    : "serverone";

  $("hostname-label").textContent = hostname;
  $("hostname-inline").textContent = hostname;
  $("footer-host").textContent = hostname;
  document.title = `${hostname} · ServerPulse`;
  setIpChip("lan-chip", "lan-value", snapshot.lan_ip, "LAN");
  setIpChip("tailscale-chip", "tailscale-value", snapshot.tailscale_ip, "Tailscale");

  const cpu = snapshot.cpu;
  const usage = clampPercent(cpu.usage_percent);
  const cores = Number(cpu.cores) || 0;
  $("cpu-value").textContent = String(Math.round(usage));
  $("cpu-badge").textContent = `${cores} ${plural(cores, "hilo", "hilos")}`;
  $("cpu-brand").textContent = cpu.brand || "CPU";
  $("cpu-brand").title = cpu.brand || "";
  $("cpu-physical").textContent = cpu.physical_cores !== null
    && cpu.physical_cores !== undefined
    && Number.isFinite(Number(cpu.physical_cores))
    ? String(cpu.physical_cores)
    : "—";
  const loadText = fmtLoad(cpu.load_avg);
  $("cpu-load").textContent = loadText;
  $("cpu-load").title = Array.isArray(cpu.load_avg) && cpu.load_avg.length >= 3
    ? `Carga promedio de 1, 5 y 15 minutos: ${loadText}`
    : "Carga promedio no disponible";
  pushHistory("cpu", usage);
  updateSpark("cpu-spark", "cpu-spark-area", "cpu-spark-line", state.history.cpu, toneForPercent(usage));

  const memory = snapshot.memory;
  const memPercent = clampPercent(memory.percent);
  const totalGib = Number(memory.total_gib);
  const usedGib = Number(memory.used_gib);
  $("ram-value").textContent = String(Math.round(memPercent));
  $("ram-badge").textContent = `Total ${fmtGib(memory.total_gib)}`;
  $("ram-sub").textContent = `${fmtGib(memory.used_gib)} usados de ${fmtGib(memory.total_gib)}`;
  $("ram-used").textContent = fmtGib(memory.used_gib);
  $("ram-available").textContent = Number.isFinite(totalGib) && Number.isFinite(usedGib)
    ? fmtGib(Math.max(0, totalGib - usedGib))
    : "—";
  pushHistory("ram", memPercent);
  updateSpark("ram-spark", "ram-spark-area", "ram-spark-line", state.history.ram, toneForPercent(memPercent));

  const disks = snapshot.disks && typeof snapshot.disks === "object" ? snapshot.disks : {};
  const internal = disks.internal && typeof disks.internal === "object" ? disks.internal : {};
  const external = disks.external && typeof disks.external === "object" ? disks.external : {};
  const internalPct = internal.percent === null || internal.percent === undefined ? NaN : Number(internal.percent);
  const hasInternal = Number.isFinite(internalPct);

  $("disk-badge").textContent = "Interno";
  $("disk-value").textContent = hasInternal ? String(Math.round(clampPercent(internalPct))) : "—";
  $("disk-sub").textContent = hasInternal
    ? `${fmtGib(internal.used_gib)} de ${fmtGib(internal.total_gib)} usados · ${internal.mount_point || "/"}`
    : "Sin métricas del disco interno.";
  updateMeter(
    "disk-internal-meter",
    "disk-internal-bar",
    hasInternal ? internalPct : 0,
    hasInternal ? toneForPercent(internalPct) : "muted",
  );

  $("disk-external-mount").textContent = external.mount_point || "/mnt/disco_externo";
  const externalMounted = Boolean(external.mounted);
  const externalPct = external.percent === null || external.percent === undefined ? NaN : Number(external.percent);
  const hasExternal = externalMounted && Number.isFinite(externalPct);
  const externalBadge = $("disk-external-badge");
  if (hasExternal) {
    const tone = toneForPercent(externalPct);
    externalBadge.textContent = fmtPercent(externalPct);
    externalBadge.dataset.tone = tone;
    updateMeter("disk-external-meter", "disk-external-bar", externalPct, tone);
    $("disk-external-sub").textContent = `${fmtGib(external.used_gib)} usados de ${fmtGib(external.total_gib)} · ${fmtGib(external.available_gib)} libres`;
  } else if (!externalMounted) {
    externalBadge.textContent = "No montado";
    externalBadge.dataset.tone = "neutral";
    updateMeter("disk-external-meter", "disk-external-bar", 0, "muted");
    $("disk-external-sub").textContent = "El disco externo no está montado.";
  } else {
    externalBadge.textContent = "Sin datos";
    externalBadge.dataset.tone = "neutral";
    updateMeter("disk-external-meter", "disk-external-bar", 0, "muted");
    $("disk-external-sub").textContent = "No se pudieron leer las métricas del disco externo.";
  }

  const uptime = Math.max(0, Number(snapshot.uptime_seconds) || 0);
  $("uptime-value").textContent = fmtUptime(uptime);
  $("uptime-badge").textContent = hostname;
  $("uptime-badge").title = `Hostname: ${hostname}`;
  if (uptime > 0) {
    if (!state.bootAt) state.bootAt = Math.floor(Date.now() / 1000) - uptime;
    const bootText = fmtBootDate(state.bootAt);
    $("uptime-since").textContent = bootText;
    $("uptime-since").title = `Arranque aproximado: ${bootText}`;
  } else {
    $("uptime-since").textContent = "—";
    $("uptime-since").title = "";
  }

  $("system-error").hidden = true;
  updateOverallStatus();
}

function setOverallStatus(tone, label, detail) {
  const pill = $("overall-status");
  pill.dataset.tone = tone;
  $("overall-label").textContent = label;
  pill.title = detail || "";
}

function updateOverallStatus() {
  const serviceList = state.services && Array.isArray(state.services.services) ? state.services.services : [];
  const dockerList = state.docker && Array.isArray(state.docker.containers) ? state.docker.containers : [];
  const counts = countServices(serviceList);
  const unhealthyDocker = dockerList.filter((item) => item && (item.health === "unhealthy" || item.state === "dead")).length;
  const errorKeys = Object.keys(state.errors).filter((key) => Boolean(state.errors[key]));
  const hasAnyData = Boolean(state.system || state.services || state.docker || state.backups);

  if (!hasAnyData) {
    if (errorKeys.length === 4) {
      setOverallStatus("err", "Sin conexión", "No se pudo contactar con el servidor.");
    } else {
      setOverallStatus("neutral", "Conectando…", "Esperando la primera actualización.");
    }
    return;
  }

  const details = [];
  if (counts.down > 0) {
    details.push(`${counts.down} ${plural(counts.down, "servicio caído", "servicios caídos")}`);
  }
  if (unhealthyDocker > 0) {
    details.push(`${unhealthyDocker} ${plural(unhealthyDocker, "contenedor con fallos", "contenedores con fallos")}`);
  }
  if (counts.degraded > 0) {
    details.push(`${counts.degraded} ${plural(counts.degraded, "servicio degradado", "servicios degradados")}`);
  }
  if (state.services && state.services.config_warning) {
    details.push("services.json con observaciones");
  }
  if (state.backups && state.backups.available === false) {
    details.push("log de backups no disponible");
  }
  if (errorKeys.length > 0) {
    details.push(errorKeys.length === 4 ? "sin conexión con el servidor" : "actualización parcial de datos");
  }

  if (counts.down > 0 || unhealthyDocker > 0) {
    setOverallStatus("err", "Requiere atención", details.join(" · "));
    return;
  }
  if (errorKeys.length === 4) {
    setOverallStatus("err", "Sin conexión", details.join(" · ") || "No se pudo contactar con el servidor.");
    return;
  }

  const pending = state.services && state.services.updated_at != null ? counts.pending : 0;
  const hasWarning = counts.degraded > 0
    || pending > 0
    || (state.services && Boolean(state.services.config_warning))
    || (state.backups && state.backups.available === false)
    || errorKeys.length > 0;
  if (hasWarning) {
    if (pending > 0) {
      details.push(`${pending} ${plural(pending, "servicio por verificar", "servicios por verificar")}`);
    }
    setOverallStatus("warn", "Atención", details.join(" · ") || "Hay elementos que requieren revisión.");
    return;
  }

  const complete = Boolean(
    state.system
    && state.services
    && state.services.updated_at != null
    && state.docker
    && state.backups,
  );
  if (!complete) {
    setOverallStatus("neutral", "Conectando…", "Esperando la primera actualización.");
    return;
  }
  setOverallStatus("ok", "Todo operativo", "Servicios, contenedores y backups sin alertas.");
}

function applyError(key) {
  const message = state.errors[key] || "Error inesperado.";
  switch (key) {
    case "system":
      $("system-error-text").textContent = state.system
        ? `No se pudieron actualizar las métricas: ${message} Se muestran los últimos datos disponibles.`
        : `No se pudieron obtener las métricas del servidor: ${message}`;
      $("system-error").hidden = false;
      break;
    case "services":
      updateServicesWarning();
      if (!state.services) {
        $("services-summary").textContent = "No disponible";
        $("services-updated").textContent = "";
        const grid = $("services-grid");
        renderHtmlPreservingFocus(
          grid,
          `<div class="empty-state">${icon("alert")}<h3>No se pudieron cargar los servicios</h3><p>${esc(message)}</p><p>El panel seguirá intentando actualizar automáticamente.</p></div>`,
        );
        grid.setAttribute("aria-busy", "false");
      }
      break;
    case "docker":
      updateDockerErrorBanner();
      updateDockerSummary();
      updateDockerFilters();
      renderDocker();
      break;
    case "backups":
      updateBackupsSummary();
      renderBackups();
      break;
    default:
      break;
  }
}

function renderHtmlPreservingFocus(container, html) {
  const active = document.activeElement;
  let focusKey = null;
  if (active && container.contains(active)) {
    focusKey = active.getAttribute("data-focus-key");
  }
  container.innerHTML = html;
  if (!focusKey) return;
  const candidates = container.querySelectorAll("[data-focus-key]");
  for (const candidate of candidates) {
    if (candidate.getAttribute("data-focus-key") === focusKey) {
      candidate.focus({ preventScroll: true });
      break;
    }
  }
}

function countServices(list) {
  const counts = { total: list.length, up: 0, degraded: 0, down: 0, unknown: 0, unmonitored: 0, pending: 0 };
  for (const service of list) {
    const health = service && service.health && typeof service.health === "object" ? service.health : {};
    if (health.state === "up") counts.up += 1;
    else if (health.state === "degraded") counts.degraded += 1;
    else if (health.state === "down") counts.down += 1;
    else {
      counts.unknown += 1;
      if (service && service.health_url) {
        if (health.checked_at === null || health.checked_at === undefined) counts.pending += 1;
      } else {
        counts.unmonitored += 1;
      }
    }
  }
  return counts;
}

function serviceHealthView(health, hasHealthUrl) {
  const data = health && typeof health === "object" ? health : {};
  const httpStatus = data.http_status !== null && data.http_status !== undefined && Number.isFinite(Number(data.http_status))
    ? `HTTP ${Number(data.http_status)}`
    : null;
  const latency = data.latency_ms !== null && data.latency_ms !== undefined && Number.isFinite(Number(data.latency_ms))
    ? `${Math.round(Number(data.latency_ms))} ms`
    : null;
  const foot = [httpStatus, latency].filter(Boolean).join(" · ");

  switch (data.state) {
    case "up":
      return { label: "Activo", tone: "ok", dot: "ok", foot: foot || "Respondiendo" };
    case "degraded":
      return { label: "Degradado", tone: "warn", dot: "warn", foot: foot || "Respuesta con errores" };
    case "down":
      return { label: "Caído", tone: "err", dot: "err", foot: "Sin respuesta" };
    default:
      if (!hasHealthUrl) {
        return { label: "Sin monitoreo", tone: "neutral", dot: "idle", foot: "Solo enlace directo" };
      }
      return {
        label: "Comprobando…",
        tone: "neutral",
        dot: "idle",
        foot: foot || "Esperando la primera verificación",
      };
  }
}

function serviceIconMarkup(service) {
  const rawIcon = typeof service.icon === "string" ? service.icon.trim().toLowerCase() : "";
  const symbol = SERVICE_ICON_MAP[rawIcon];
  if (symbol) {
    return `<span class="service-icon" aria-hidden="true">${icon(symbol)}</span>`;
  }
  const name = typeof service.name === "string" && service.name.trim() ? service.name.trim() : "?";
  return `<span class="service-icon" aria-hidden="true">${esc(name.charAt(0).toUpperCase())}</span>`;
}

function serviceCardMarkup(service) {
  const name = typeof service.name === "string" && service.name.trim() ? service.name.trim() : "Servicio";
  const id = String(service.id ?? "");
  const healthView = serviceHealthView(service.health, Boolean(service.health_url));
  const href = resolveServiceUrl(service.url);
  const description = service.description
    ? `<p class="service-desc">${esc(service.description)}</p>`
    : `<p class="service-desc"></p>`;
  const tag = href === "#" ? "div" : "a";
  const linkAttrs = href === "#" ? "" : `href="${esc(href)}" target="_blank" rel="noopener noreferrer"`;
  const aria = href === "#"
    ? `${name} — ${healthView.label}. URL no disponible.`
    : `${name} — ${healthView.label}. Abrir en una pestaña nueva.`;

  return `<${tag} class="service-card" ${linkAttrs} data-service-id="${esc(id)}" data-focus-key="service-${esc(id)}" aria-label="${esc(aria)}">
    <div class="service-top">
      ${serviceIconMarkup(service)}
      <span class="service-health" data-tone="${healthView.tone}"><span class="status-dot dot-${healthView.dot}" aria-hidden="true"></span>${esc(healthView.label)}</span>
    </div>
    <div>
      <h4 class="service-name"><span>${esc(name)}</span>${icon("external")}</h4>
      ${description}
    </div>
    <div class="service-foot"><span>${esc(healthView.foot)}</span></div>
  </${tag}>`;
}

function groupServices(services) {
  const groups = new Map();
  for (const service of services) {
    const rawGroup = service && typeof service.group === "string" ? service.group.trim() : "";
    const group = rawGroup || "General";
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(service);
  }
  return groups;
}

function servicesSignature(snapshot) {
  const list = Array.isArray(snapshot.services) ? snapshot.services : [];
  return JSON.stringify({
    warning: snapshot.config_warning || null,
    services: list.map((service) => [
      service.id,
      service.name,
      service.description,
      service.url,
      service.group,
      service.icon,
      Boolean(service.health_url),
      service.health && service.health.state,
      service.health && service.health.http_status,
      service.health && service.health.latency_ms,
      service.health && service.health.checked_at,
    ]),
  });
}

function renderServicesGrid() {
  const container = $("services-grid");
  if (!state.services) return;
  const services = Array.isArray(state.services.services) ? state.services.services : [];
  let html;
  if (services.length === 0) {
    const copy = state.services.config_warning
      ? "Revisá services.json; cuando vuelva a ser válido, los servicios aparecerán automáticamente."
      : "Agregá servicios en services.json y se cargarán automáticamente en unos segundos.";
    html = `<div class="empty-state">${icon("server")}<h3>No hay servicios para mostrar</h3><p>${esc(copy)}</p></div>`;
  } else {
    const groups = groupServices(services);
    html = Array.from(groups.entries()).map(([group, items]) => {
      const cards = items.map(serviceCardMarkup).join("");
      const countLabel = `${items.length} ${plural(items.length, "servicio", "servicios")}`;
      return `<div class="service-group">
        <div class="service-group-head"><h3>${esc(group)}</h3><span class="service-group-count">${countLabel}</span></div>
        <div class="service-grid">${cards}</div>
      </div>`;
    }).join("");
  }
  renderHtmlPreservingFocus(container, html);
  container.setAttribute("aria-busy", "false");
}

function updateServicesWarning() {
  const banner = $("services-warning");
  const text = $("services-warning-text");
  const messages = [];
  if (state.services && state.services.config_warning) {
    messages.push(state.services.config_warning);
  }
  if (state.errors.services) {
    messages.push(
      `No se pudieron actualizar los servicios: ${state.errors.services}`
      + (state.services ? " Se muestran los últimos datos disponibles." : ""),
    );
  }
  if (messages.length === 0) {
    banner.hidden = true;
    text.textContent = "";
    return;
  }
  text.textContent = messages.join(" ");
  banner.hidden = false;
}

function updateServicesSummary() {
  const summary = $("services-summary");
  const updated = $("services-updated");
  const snapshot = state.services;
  if (!snapshot) {
    if (!state.errors.services) summary.textContent = "Cargando…";
    updated.textContent = "";
    return;
  }
  const list = Array.isArray(snapshot.services) ? snapshot.services : [];
  if (snapshot.updated_at === null || snapshot.updated_at === undefined) {
    summary.textContent = list.length
      ? "Comprobando servicios…"
      : snapshot.config_warning ? "Sin servicios" : "Sin servicios configurados";
    updated.textContent = "";
    updated.title = "";
    return;
  }
  const counts = countServices(list);
  if (counts.total === 0) {
    summary.textContent = "Sin servicios configurados";
  } else {
    const parts = [`${counts.up} ${plural(counts.up, "activo", "activos")}`];
    if (counts.degraded > 0) parts.push(`${counts.degraded} ${plural(counts.degraded, "degradado", "degradados")}`);
    if (counts.down > 0) parts.push(`${counts.down} ${plural(counts.down, "caído", "caídos")}`);
    if (counts.pending > 0) parts.push(`${counts.pending} ${plural(counts.pending, "pendiente", "pendientes")}`);
    if (counts.unmonitored > 0) parts.push(`${counts.unmonitored} sin monitoreo`);
    summary.textContent = parts.join(" · ");
  }
  const checked = fmtRelative(snapshot.updated_at);
  updated.textContent = state.errors.services ? "Sin actualizar" : (checked ? `Chequeado ${checked}` : "");
  updated.title = state.errors.services || "";
}

function applyServices(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || !Array.isArray(snapshot.services)) {
    throw new Error("invalid services payload");
  }
  state.services = snapshot;
  const signature = servicesSignature(snapshot);
  if (signature !== state.signatures.services) {
    state.signatures.services = signature;
    renderServicesGrid();
  }
  updateServicesSummary();
  updateServicesWarning();
  updateOverallStatus();
}

function dockerList() {
  if (!state.docker || !Array.isArray(state.docker.containers)) return [];
  return state.docker.containers.filter((item) => item && typeof item === "object");
}

function containerRawState(container) {
  return typeof container.state === "string" ? container.state.toLowerCase() : "unknown";
}

function containerIsRunning(container) {
  const raw = containerRawState(container);
  return raw === "running" || raw === "restarting";
}

function containerStateMeta(container) {
  const raw = containerRawState(container);
  const label = CONTAINER_STATE_LABELS[raw] || raw || "Desconocido";
  let tone = "neutral";
  if (raw === "running") tone = "ok";
  else if (raw === "dead") tone = "err";
  else if (raw === "restarting" || raw === "paused" || raw === "removing") tone = "warn";
  return { label, tone };
}

function containerHealthMeta(container) {
  if (container.health === null || container.health === undefined) return null;
  const raw = String(container.health).toLowerCase();
  if (!raw) return null;
  const label = CONTAINER_HEALTH_LABELS[raw] || raw;
  let tone = "neutral";
  if (raw === "healthy") tone = "ok";
  else if (raw === "unhealthy") tone = "err";
  else if (raw === "starting") tone = "warn";
  return { label, tone };
}

function dockerCounts() {
  const list = dockerList();
  let running = 0;
  let unhealthy = 0;
  for (const container of list) {
    if (containerIsRunning(container)) running += 1;
    const health = containerHealthMeta(container);
    if ((health && health.tone === "err") || containerRawState(container) === "dead") unhealthy += 1;
  }
  return { total: list.length, running, stopped: list.length - running, unhealthy };
}

function filteredDockerList() {
  const list = dockerList();
  if (state.dockerFilter === "running") return list.filter(containerIsRunning);
  if (state.dockerFilter === "stopped") return list.filter((container) => !containerIsRunning(container));
  return list;
}

function containerRowMarkup(container) {
  const id = String(container.id ?? "");
  const shortId = id.slice(0, 12);
  const name = typeof container.name === "string" && container.name.trim() ? container.name.trim() : shortId || "sin-nombre";
  const image = typeof container.image === "string" && container.image.trim() ? container.image.trim() : "—";
  const status = typeof container.status === "string" ? container.status.trim() : "";
  const project = typeof container.project === "string" ? container.project.trim() : "";
  const service = typeof container.service === "string" ? container.service.trim() : "";
  const isProtected = Boolean(container.protected);
  const stateMeta = containerStateMeta(container);
  const healthMeta = containerHealthMeta(container);
  const projectLabel = project && service ? `${project} / ${service}` : project || service;

  const lockIcon = isProtected
    ? `<span class="container-protected-icon" title="Contenedor protegido: no se puede reiniciar desde ServerPulse">${icon("lock")}</span>`
    : "";
  const projectTag = projectLabel
    ? `<span class="project-tag" title="Proyecto: ${esc(projectLabel)}">${esc(projectLabel)}</span>`
    : "";
  const healthBadge = healthMeta
    ? `<span class="state-chip" data-tone="${healthMeta.tone}">${esc(healthMeta.label)}</span>`
    : "";
  const action = isProtected
    ? `<span class="state-chip" data-tone="neutral" title="Contenedor protegido: no se puede reiniciar desde ServerPulse">${icon("lock")}Protegido</span>`
    : `<button type="button" class="btn btn-danger-ghost btn-sm" data-action="restart" data-container-id="${esc(id)}" data-container-name="${esc(name)}" data-focus-key="restart-${esc(id)}" aria-label="Reiniciar contenedor ${esc(name)}">${icon("refresh")}<span>Reiniciar</span></button>`;

  return `<div class="container-row" data-container-id="${esc(id)}">
    <div class="container-col-name">
      <div class="container-name-line">
        <span class="container-name" title="${esc(name)}">${esc(name)}</span>
        ${lockIcon}
      </div>
      <div class="container-sub">
        ${projectTag}
        <span class="container-id mono" title="ID: ${esc(id)}">${esc(shortId)}</span>
      </div>
    </div>
    <div class="container-col-image">
      <span class="container-image" title="${esc(image)}">${esc(image)}</span>
    </div>
    <div class="container-col-state">
      <div class="container-state-badges">
        <span class="state-chip" data-tone="${stateMeta.tone}">${esc(stateMeta.label)}</span>
        ${healthBadge}
      </div>
      <span class="container-status-text" title="${esc(status)}">${esc(status || "Sin detalle de estado")}</span>
    </div>
    <div class="container-col-action">${action}</div>
  </div>`;
}

function dockerSignature(snapshot) {
  const list = Array.isArray(snapshot.containers) ? snapshot.containers : [];
  return JSON.stringify(list.map((container) => [
    container.id,
    container.name,
    container.image,
    container.state,
    container.health,
    container.status,
    container.project,
    container.service,
    container.protected,
  ]));
}

function renderDocker() {
  const body = $("docker-body");
  const snapshot = state.docker;
  if (!snapshot) {
    if (!state.errors.docker) return;
    body.innerHTML = `<div class="empty-state">${icon("alert")}<h3>No se pudieron cargar los contenedores</h3><p>${esc(state.errors.docker)}</p><button type="button" class="btn btn-ghost btn-sm" data-action="retry-docker" data-focus-key="retry-docker">${icon("refresh")}<span>Reintentar ahora</span></button></div>`;
    body.setAttribute("aria-busy", "false");
    return;
  }

  const all = dockerList();
  const visible = filteredDockerList();
  let html;
  if (all.length === 0) {
    html = `<div class="empty-state">${icon("box")}<h3>No hay contenedores visibles</h3><p>El proxy de Docker no devolvió contenedores. Verificá que el proxy esté activo y permita listar contenedores.</p></div>`;
  } else if (visible.length === 0) {
    const filterLabel = state.dockerFilter === "running" ? "activos" : "detenidos";
    html = `<div class="empty-state">${icon("server")}<h3>Sin contenedores ${filterLabel}</h3><p>Cambiá el filtro para ver el resto de los contenedores.</p></div>`;
  } else {
    html = `<div class="container-head-row" aria-hidden="true"><span>Contenedor</span><span>Imagen</span><span>Estado</span><span>Acción</span></div>${visible.map(containerRowMarkup).join("")}`;
  }
  renderHtmlPreservingFocus(body, html);
  body.setAttribute("aria-busy", "false");
}

function updateDockerFilters() {
  const counts = dockerCounts();
  $("filter-count-all").textContent = String(counts.total);
  $("filter-count-running").textContent = String(counts.running);
  $("filter-count-stopped").textContent = String(counts.stopped);
  const tabs = document.querySelectorAll(".filter-tab");
  for (const tab of tabs) {
    const active = tab.dataset.filter === state.dockerFilter;
    tab.setAttribute("aria-pressed", active ? "true" : "false");
  }
}

function updateDockerErrorBanner() {
  const banner = $("docker-error");
  const text = $("docker-error-text");
  if (!state.errors.docker) {
    banner.hidden = true;
    text.textContent = "";
    return;
  }
  text.textContent = state.docker
    ? `No se pudieron actualizar los contenedores: ${state.errors.docker} Se muestran los últimos datos disponibles.`
    : `No se pudieron obtener los contenedores: ${state.errors.docker}`;
  banner.hidden = false;
}

function updateDockerSummary() {
  const summary = $("docker-summary");
  const updated = $("docker-updated");
  if (!state.docker) {
    summary.textContent = state.errors.docker ? "No disponible" : "Cargando…";
    updated.textContent = "";
    updated.title = "";
    return;
  }
  const counts = dockerCounts();
  if (counts.total === 0) {
    summary.textContent = "Sin contenedores";
  } else {
    const parts = [
      `${counts.running} ${plural(counts.running, "activo", "activos")}`,
      `${counts.stopped} ${plural(counts.stopped, "detenido", "detenidos")}`,
      `${counts.total} en total`,
    ];
    if (counts.unhealthy > 0) {
      parts.push(`${counts.unhealthy} ${plural(counts.unhealthy, "con fallos", "con fallos")}`);
    }
    summary.textContent = parts.join(" · ");
  }
  const checked = state.dockerUpdatedAt ? fmtRelative(state.dockerUpdatedAt) : "";
  updated.textContent = state.errors.docker ? "Sin actualizar" : (checked ? `Chequeado ${checked}` : "");
  updated.title = state.errors.docker || "";
}

function applyDocker(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || !Array.isArray(snapshot.containers)) {
    throw new Error("invalid docker payload");
  }
  state.docker = snapshot;
  state.dockerUpdatedAt = Math.floor(Date.now() / 1000);
  const signature = dockerSignature(snapshot);
  if (signature !== state.signatures.docker) {
    state.signatures.docker = signature;
    renderDocker();
  }
  updateDockerErrorBanner();
  updateDockerFilters();
  updateDockerSummary();
  updateOverallStatus();
}

function resetRestartState() {
  state.restart.id = null;
  state.restart.name = null;
  state.restart.pending = false;
  const error = $("restart-dialog-error");
  if (error) {
    error.hidden = true;
    error.textContent = "";
  }
  const confirm = $("restart-confirm");
  if (confirm) {
    confirm.disabled = false;
    confirm.removeAttribute("aria-busy");
  }
  const cancel = $("restart-cancel");
  if (cancel) cancel.disabled = false;
  const close = $("restart-dialog-close");
  if (close) close.disabled = false;
  const label = $("restart-confirm-label");
  if (label) label.textContent = "Reiniciar contenedor";
}

function setRestartPending(pending) {
  state.restart.pending = pending;
  const confirm = $("restart-confirm");
  const cancel = $("restart-cancel");
  const close = $("restart-dialog-close");
  confirm.disabled = pending;
  cancel.disabled = pending;
  close.disabled = pending;
  $("restart-confirm-label").textContent = pending ? "Reiniciando…" : "Reiniciar contenedor";
  if (pending) confirm.setAttribute("aria-busy", "true");
  else confirm.removeAttribute("aria-busy");
}

function openRestartDialog(id, name) {
  const dialog = $("restart-dialog");
  if (!dialog || !id) return;
  resetRestartState();
  state.restart.id = id;
  state.restart.name = name || String(id).slice(0, 12);
  $("restart-dialog-name").textContent = state.restart.name;
  if (!dialog.open) {
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }
  const cancel = $("restart-cancel");
  if (cancel) cancel.focus();
}

function closeRestartDialog(force = false) {
  if (state.restart.pending && !force) return;
  const dialog = $("restart-dialog");
  if (dialog && dialog.open) {
    if (typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
  }
  resetRestartState();
}

async function confirmRestart() {
  if (state.restart.pending || !state.restart.id) return;
  const id = state.restart.id;
  const name = state.restart.name || id.slice(0, 12);
  const errorBox = $("restart-dialog-error");
  errorBox.hidden = true;
  errorBox.textContent = "";
  setRestartPending(true);
  try {
    await apiFetch(`/api/docker/${encodeURIComponent(id)}/restart`, {
      method: "POST",
      headers: { "X-Requested-With": "serverpulse" },
      timeoutMs: 25000,
    });
    showToast(`Reinicio solicitado para ${name}.`, "ok");
    closeRestartDialog(true);
    await pollNow();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      handleUnauthorized();
      return;
    }
    errorBox.textContent = error instanceof Error
      ? `No se pudo reiniciar el contenedor: ${error.message}`
      : "No se pudo reiniciar el contenedor.";
    errorBox.hidden = false;
    setRestartPending(false);
  }
}

function handleDockerClick(event) {
  if (!(event.target instanceof Element)) return;
  const body = $("docker-body");
  const button = event.target.closest("button[data-action]");
  if (!button || !body.contains(button)) return;
  if (button.dataset.action === "restart") {
    const id = button.dataset.containerId || "";
    const name = button.dataset.containerName || "";
    if (id) openRestartDialog(id, name);
  } else if (button.dataset.action === "retry-docker") {
    pollNow();
  }
}

function backupStatusMeta(status) {
  const isOk = String(status || "").toLowerCase() === "ok";
  return {
    tone: isOk ? "ok" : "err",
    tag: isOk ? "OK" : "ERROR",
    pill: isOk ? "Backup correcto" : "Backup con error",
  };
}

function backupTimestamp(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "—";
}

function backupMessage(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "Sin mensaje registrado.";
}

function backupIso(timestamp) {
  return typeof timestamp === "string" && timestamp.includes(" ")
    ? timestamp.replace(" ", "T")
    : timestamp || "";
}

function backupEntryMarkup(entry) {
  const item = entry && typeof entry === "object" ? entry : {};
  const timestamp = backupTimestamp(item.timestamp);
  const meta = backupStatusMeta(item.status);
  const message = backupMessage(item.message);
  return `<article class="backup-entry">
    <div class="backup-entry-head">
      <span class="backup-tag" data-tone="${meta.tone}">${meta.tag}</span>
      <time datetime="${esc(backupIso(timestamp))}">${esc(timestamp)}</time>
    </div>
    <p class="backup-entry-msg">${esc(message)}</p>
  </article>`;
}

function backupLatestMarkup(entry) {
  const item = entry && typeof entry === "object" ? entry : {};
  const timestamp = backupTimestamp(item.timestamp);
  const meta = backupStatusMeta(item.status);
  const message = backupMessage(item.message);
  return `<div class="backup-latest">
    <div class="backups-subtitle">Último resultado</div>
    <span class="backup-pill" data-tone="${meta.tone}">${meta.tone === "ok" ? icon("check") : icon("alert")}${meta.pill}</span>
    <span class="backup-time">${esc(timestamp)}</span>
    <p class="backup-message">${esc(message)}</p>
    <p class="backup-note">Resultado más reciente registrado en backup.log. El historial muestra los últimos registros disponibles.</p>
  </div>`;
}

function backupsSignature(snapshot) {
  return JSON.stringify({
    available: snapshot.available,
    error: snapshot.error || null,
    last: snapshot.last || null,
    entries: Array.isArray(snapshot.entries) ? snapshot.entries : [],
  });
}

function renderBackups() {
  const container = $("backups-content");
  const snapshot = state.backups;
  if (!snapshot) {
    if (!state.errors.backups) return;
    container.innerHTML = `<div class="backup-unavailable">
      <span class="empty-icon">${icon("archive")}</span>
      <p class="backup-message">No se pudieron obtener los datos de backups: ${esc(state.errors.backups)}</p>
      <p class="backup-note">El panel seguirá intentando actualizar automáticamente.</p>
    </div>`;
    container.setAttribute("aria-busy", "false");
    return;
  }

  let html;
  if (!snapshot.available) {
    const message = typeof snapshot.error === "string" && snapshot.error.trim()
      ? snapshot.error.trim()
      : "No se pudo leer el archivo de backups.";
    html = `<div class="backup-unavailable">
      <span class="empty-icon">${icon("archive")}</span>
      <p class="backup-message">${esc(message)}</p>
      <p class="backup-note">Verificá que backup.log exista en el servidor y esté montado como solo lectura en el contenedor.</p>
    </div>`;
  } else {
    const entries = Array.isArray(snapshot.entries) ? snapshot.entries : [];
    const last = snapshot.last && typeof snapshot.last === "object" ? snapshot.last : (entries.length ? entries[0] : null);
    const latestHtml = last
      ? backupLatestMarkup(last)
      : `<div class="backup-latest">
          <div class="backups-subtitle">Último resultado</div>
          <p class="backup-empty">Todavía no hay registros de backups en el archivo.</p>
          <p class="backup-note">Cuando se ejecute el próximo backup, el resultado aparecerá acá.</p>
        </div>`;
    const historyHtml = entries.length
      ? `<div class="backup-list">${entries.map(backupEntryMarkup).join("")}</div>`
      : `<p class="backup-empty">No hay registros para mostrar en el historial.</p>`;
    html = `<div class="backups-layout">
      ${latestHtml}
      <div class="backup-history">
        <div class="backups-subtitle">Historial</div>
        ${historyHtml}
      </div>
    </div>`;
  }
  container.innerHTML = html;
  container.setAttribute("aria-busy", "false");
}

function updateBackupsSummary() {
  const summary = $("backups-summary");
  const snapshot = state.backups;
  if (!snapshot) {
    summary.textContent = state.errors.backups ? "No disponible" : "Cargando…";
    summary.title = state.errors.backups || "";
    return;
  }

  let text;
  if (!snapshot.available) {
    text = "Registro no disponible";
  } else if (snapshot.last && typeof snapshot.last === "object") {
    const meta = backupStatusMeta(snapshot.last.status);
    const rawTimestamp = backupTimestamp(snapshot.last.timestamp);
    const date = rawTimestamp !== "—" ? new Date(rawTimestamp.replace(" ", "T")) : null;
    const relative = date && !Number.isNaN(date.getTime())
      ? fmtRelative(Math.floor(date.getTime() / 1000))
      : "";
    const base = meta.tone === "ok" ? "Último backup correcto" : "Último backup con error";
    text = relative ? `${base} · ${relative}` : base;
  } else {
    text = "Sin registros";
  }
  summary.textContent = state.errors.backups ? `${text} · sin actualizar` : text;
  summary.title = snapshot.available
    ? (state.errors.backups || (snapshot.last ? backupTimestamp(snapshot.last.timestamp) : ""))
    : (snapshot.error || "Registro no disponible");
}

function applyBackups(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || !Array.isArray(snapshot.entries)) {
    throw new Error("invalid backups payload");
  }
  state.backups = snapshot;
  const signature = backupsSignature(snapshot);
  if (signature !== state.signatures.backups) {
    state.signatures.backups = signature;
    renderBackups();
  }
  updateBackupsSummary();
  updateOverallStatus();
}

async function handlePinSubmit(event) {
  event.preventDefault();
  if (state.pinBusy) return;
  const input = $("pin-input");
  const pin = input.value;
  if (!pin) {
    showPinError("Ingresá el PIN de acceso.");
    return;
  }
  hidePinError();
  state.pinBusy = true;
  const submit = $("pin-submit");
  submit.disabled = true;
  submit.textContent = "Ingresando…";
  submit.setAttribute("aria-busy", "true");
  try {
    await apiFetch("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ pin }),
      timeoutMs: 8000,
    });
    input.value = "";
    state.pinBusy = false;
    submit.disabled = false;
    submit.textContent = "Ingresar";
    submit.removeAttribute("aria-busy");
    unlockApp();
    startPolling();
  } catch (error) {
    state.pinBusy = false;
    submit.disabled = false;
    submit.textContent = "Ingresar";
    submit.removeAttribute("aria-busy");
    showPinError(error instanceof Error ? error.message : "No se pudo iniciar sesión.");
  }
}

async function handleLogout() {
  const button = $("logout-btn");
  if (!button || button.disabled) return;
  button.disabled = true;
  try {
    await apiFetch("/api/auth/logout", { method: "POST", timeoutMs: 6000 });
    state.authenticated = false;
    state.epoch += 1;
    stopPolling();
    closeRestartDialog(true);
    window.location.reload();
  } catch (error) {
    button.disabled = false;
    if (error instanceof ApiError && error.status === 401) {
      handleUnauthorized();
      return;
    }
    showToast("No se pudo cerrar la sesión. Intentá nuevamente.", "err");
  }
}

async function handleIpChipClick(chip) {
  const value = chip.dataset.copy || "";
  if (!value) return;
  const copied = await copyText(value);
  if (copied) showToast(`IP copiada: ${value}`, "ok");
  else showToast("No se pudo copiar la IP.", "err");
}

function bindStaticEvents() {
  $("boot-retry").addEventListener("click", () => {
    hideBootError();
    bootstrap();
  });

  $("pin-form").addEventListener("submit", handlePinSubmit);
  $("pin-input").addEventListener("input", () => {
    if (!$("pin-error").hidden) hidePinError();
  });

  $("logout-btn").addEventListener("click", handleLogout);

  const dialog = $("restart-dialog");
  $("restart-dialog-close").addEventListener("click", () => closeRestartDialog(false));
  $("restart-cancel").addEventListener("click", () => closeRestartDialog(false));
  $("restart-confirm").addEventListener("click", confirmRestart);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!state.restart.pending) closeRestartDialog(false);
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog && !state.restart.pending) closeRestartDialog(false);
  });
  dialog.addEventListener("close", () => {
    if (!state.restart.pending) resetRestartState();
  });

  $("docker-body").addEventListener("click", handleDockerClick);
  const tabs = document.querySelectorAll(".filter-tab");
  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      const next = tab.dataset.filter;
      if (!["all", "running", "stopped"].includes(next) || next === state.dockerFilter) return;
      state.dockerFilter = next;
      updateDockerFilters();
      if (state.docker) renderDocker();
    });
  }

  $("lan-chip").addEventListener("click", () => handleIpChipClick($("lan-chip")));
  $("tailscale-chip").addEventListener("click", () => handleIpChipClick($("tailscale-chip")));

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.authenticated) pollNow();
  });
  window.addEventListener("online", () => {
    if (state.authenticated) pollNow();
  });
}

function init() {
  bindStaticEvents();
  bootstrap();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init, { once: true });
} else {
  init();
}
