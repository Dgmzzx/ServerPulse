"use strict";

const POLL_MS = 3000;
const SERVICE_ICON_BASE = "https://cdn.jsdelivr.net/gh/walkxcode/dashboard-icons/png/";
const SERVICE_ICON_MAP = {
  immich: "immich",
  crafty: "crafty-controller",
  "crafty-controller": "crafty-controller",
  portainer: "portainer",
  npm: "nginx-proxy-manager",
  "nginx-proxy-manager": "nginx-proxy-manager",
  pihole: "pi-hole",
  "pi-hole": "pi-hole",
  "uptime-kuma": "uptime-kuma",
  ntfy: "ntfy",
  "barberia-app": "barberia", // fallback handled if missing
};
const SERVICE_DESC = {
  immich: "Fotos y backups",
  crafty: "Servidores de juego",
  "crafty-controller": "Servidores de juego",
  portainer: "Contenedores Docker",
  npm: "Proxy y certificados",
  "nginx-proxy-manager": "Proxy y certificados",
  pihole: "DNS y bloqueo de anuncios",
  "pi-hole": "DNS y bloqueo de anuncios",
  "uptime-kuma": "Monitoreo de estado",
  ntfy: "Notificaciones push",
  "barberia-app": "Turnos y reservas",
};
const SERVICE_GROUP = {
  immich: "media",
  crafty: "games",
  "crafty-controller": "games",
  portainer: "admin",
  npm: "admin",
  "nginx-proxy-manager": "admin",
  pihole: "admin",
  "pi-hole": "admin",
  "uptime-kuma": "admin",
  ntfy: "admin",
  "barberia-app": "admin",
};

const state = {
  pinRequired: false,
  authenticated: false,
  epoch: 0,
  pollTimer: null,
  inFlight: false,
  bootRetry: null,
  authReloading: false,
  pinBusy: false,
  system: null,
  services: null,
  docker: null,
  backups: null,
  dockerUpdatedAt: null,
  errors: { system: null, services: null, docker: null, backups: null },
  dockerFilter: "all",
  lastSync: null,
  signatures: { services: "", docker: "", backups: "" },
  restart: { id: null, name: null, pending: false },
  toastTimer: null,
  search: "",
};

const nf1 = new Intl.NumberFormat("es-AR", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const nf0 = new Intl.NumberFormat("es-AR", { maximumFractionDigits: 0 });
const timeFmt = new Intl.DateTimeFormat("es-AR", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

function $(id) { return document.getElementById(id); }
function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function clamp(n) { n = Number(n); return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0; }
function fmtGiB(v) { const n = Number(v); return Number.isFinite(n) ? `${nf1.format(n)} GiB` : "—"; }
function fmtClock(d) { return timeFmt.format(d); }
function fmtUptime(total) {
  total = Math.max(0, Math.floor(Number(total) || 0));
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}
function fmtRelative(unix) {
  const s = Number(unix);
  if (!Number.isFinite(s) || s <= 0) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - Math.floor(s));
  if (diff < 5) return "ahora";
  if (diff < 60) return `hace ${diff}s`;
  if (diff < 3600) return `hace ${Math.floor(diff / 60)} min`;
  if (diff < 86400) return `hace ${Math.floor(diff / 3600)} h`;
  return `hace ${Math.floor(diff / 86400)} d`;
}
function toneForPercent(v, warn = 80, err = 92) {
  const n = clamp(v);
  if (n >= err) return "err";
  if (n >= warn) return "warn";
  return "ok";
}
function normalizeKey(v) {
  return String(v || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

class ApiError extends Error {
  constructor(message, status = 0, code = "error") { super(message); this.name = "ApiError"; this.status = status; this.code = code; }
}

async function apiFetch(path, options = {}) {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 7000;
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const headers = new Headers(options.headers || {});
  if (options.body !== undefined && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  try {
    const res = await fetch(path, { method: options.method || "GET", headers, body: options.body, credentials: "same-origin", cache: "no-store", signal: controller.signal });
    if (!res.ok) {
      let message = `Error HTTP ${res.status}.`;
      let code = "http_error";
      try {
        const payload = await res.json();
        if (payload && payload.error && typeof payload.error.message === "string") { message = payload.error.message; code = payload.error.code || code; }
      } catch {}
      throw new ApiError(message, res.status, code);
    }
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("application/json")) return await res.json();
    return await res.text();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err && err.name === "AbortError") throw new ApiError("La solicitud tardó demasiado.", 0, "timeout");
    throw new ApiError("No se pudo conectar con serverone.", 0, "network");
  } finally {
    window.clearTimeout(timer);
  }
}

async function copyText(text) {
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; } } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = text; ta.setAttribute("readonly", ""); ta.style.position = "absolute"; ta.style.left = "-9999px";
    document.body.appendChild(ta); ta.select(); const ok = document.execCommand("copy"); ta.remove(); return ok;
  } catch { return false; }
}

function showToast(message, tone = "neutral") {
  const el = $("toast");
  el.textContent = message;
  el.dataset.tone = tone;
  el.classList.add("show");
  el.hidden = false;
  window.clearTimeout(state.toastTimer);
  state.toastTimer = window.setTimeout(() => { el.classList.remove("show"); }, 2400);
}

function setSync(text, mode) {
  const el = $("sync-status");
  el.textContent = text;
  el.dataset.state = mode || "idle";
}

/* auth / bootstrap */
function showPinGate() {
  state.authenticated = false;
  state.epoch += 1;
  stopPolling();
  $("pin-gate").hidden = false;
  $("app").inert = true;
  $("logout-btn").hidden = true;
  $("pin-error").hidden = true;
  $("pin-error").textContent = "";
  $("pin-input").value = "";
  window.requestAnimationFrame(() => $("pin-input").focus());
}
function unlockApp() {
  state.authenticated = true;
  $("pin-gate").hidden = true;
  $("app").inert = false;
  $("logout-btn").hidden = !state.pinRequired;
  setOverall("neutral", "Conectando…");
}
function showBootError(msg) {
  $("boot-error-text").textContent = msg;
  $("boot-error").hidden = false;
  $("app").inert = false;
}
function hideBootError() { $("boot-error").hidden = true; }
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
  window.clearTimeout(state.bootRetry);
  state.bootRetry = null;
  try {
    const s = await apiFetch("/api/auth/status", { timeoutMs: 5000 });
    state.pinRequired = Boolean(s && s.pin_required);
    state.authenticated = Boolean(s && s.authenticated);
    hideBootError();
    const host = $("hostname-label").textContent || "serverone";
    $("gate-host").textContent = host;
    if (state.pinRequired && !state.authenticated) { showPinGate(); return; }
    unlockApp();
    startPolling();
  } catch (err) {
    showPinGate();
    $("pin-gate").hidden = true;
    showBootError(`${err.message} Reintentando…`);
    state.bootRetry = window.setTimeout(bootstrap, 4000);
  }
}

function stopPolling() { if (state.pollTimer !== null) { window.clearTimeout(state.pollTimer); state.pollTimer = null; } }
function startPolling() { state.epoch += 1; const epoch = state.epoch; state.authenticated = true; stopPolling(); pollTick(epoch); }
function schedulePoll(epoch) { stopPolling(); state.pollTimer = window.setTimeout(() => { state.pollTimer = null; pollTick(epoch); }, POLL_MS); }

async function pollTick(epoch = state.epoch) {
  if (!state.authenticated || epoch !== state.epoch || document.hidden) return;
  if (state.inFlight) { schedulePoll(epoch); return; }
  state.inFlight = true;
  state.pollTimer = null;
  try { await pollAll(epoch); } finally { state.inFlight = false; }
  if (!state.authenticated || epoch !== state.epoch) return;
  if (!document.hidden) schedulePoll(epoch);
}

async function pollAll(epoch) {
  setSync("Actualizando…", "syncing");
  const endpoints = [["system", "/api/system"], ["services", "/api/services"], ["docker", "/api/docker"], ["backups", "/api/backups"]];
  const results = await Promise.allSettled(endpoints.map(([, p]) => apiFetch(p, { timeoutMs: 6500 })));
  if (!state.authenticated || epoch !== state.epoch) return;
  const apply = { system: applySystem, services: applyServices, docker: applyDocker, backups: applyBackups };
  let ok = 0;
  for (let i = 0; i < results.length; i++) {
    const [key] = endpoints[i];
    const r = results[i];
    if (r.status === "fulfilled") {
      try { state.errors[key] = null; apply[key](r.value); ok++; }
      catch { state.errors[key] = "Formato inesperado."; applyError(key); }
    } else {
      const err = r.reason;
      if (err instanceof ApiError && err.status === 401) { handleUnauthorized(); return; }
      state.errors[key] = err instanceof Error ? err.message : "Error inesperado.";
      applyError(key);
    }
  }
  if (!state.authenticated || epoch !== state.epoch) return;
  const failed = results.length - ok;
  if (ok > 0) state.lastSync = new Date();
  if (failed === 0) setSync("Actualizado", "ok");
  else if (ok === 0) setSync("Sin conexión", "error");
  else setSync("Actualización parcial", "error");
  $("last-sync").textContent = state.lastSync ? `Actualizado ${fmtClock(state.lastSync)}` : "—";
  updateOverall();
}

async function pollNow() {
  if (!state.authenticated || state.inFlight) return;
  stopPolling();
  await pollTick(state.epoch);
}

/* overall status */
function setOverall(tone, text) {
  const pill = $("overall-pill");
  pill.dataset.tone = tone;
  $("overall-text").textContent = text;
}

function updateOverall() {
  const services = state.services && Array.isArray(state.services.services) ? state.services.services : [];
  const docker = state.docker && Array.isArray(state.docker.containers) ? state.docker.containers : [];
  const hasAny = state.system || state.services || state.docker || state.backups;
  const errs = Object.keys(state.errors).filter((k) => state.errors[k]);

  let down = 0, degraded = 0, pending = 0;
  for (const s of services) {
    const st = s && s.health ? s.health.state : "unknown";
    if (st === "down") down++;
    else if (st === "degraded") degraded++;
    else if (st !== "up") {
      if (s && s.health_url && (s.health.checked_at === null || s.health.checked_at === undefined)) pending++;
    }
  }
  const dockerBad = docker.filter((c) => c && (c.health === "unhealthy" || c.state === "dead")).length;

  if (!hasAny) { setOverall(errs.length ? "err" : "neutral", errs.length ? "Sin conexión" : "Conectando…"); return; }
  if (down > 0 || dockerBad > 0) { setOverall("err", "Requiere atención"); return; }
  if (errs.length === 4) { setOverall("err", "Sin conexión"); return; }
  if (degraded > 0 || pending > 0 || errs.length > 0 || (state.services && state.services.config_warning) || (state.backups && state.backups.available === false)) {
    setOverall("warn", pending > 0 && !degraded && !errs.length ? "Verificando…" : "Atención");
    return;
  }
  const complete = state.system && state.services && state.services.updated_at != null && state.docker && state.backups;
  setOverall(complete ? "ok" : "neutral", complete ? "Todo operativo" : "Conectando…");
}

/* system */
function applySystem(snap) {
  if (!snap || !snap.cpu || !snap.memory) throw new Error("invalid system");
  state.system = snap;
  const host = (typeof snap.hostname === "string" && snap.hostname.trim()) ? snap.hostname.trim() : "serverone";
  $("hostname-label").textContent = host;
  $("footer-host").textContent = host;
  $("gate-host").textContent = host;
  document.title = `ServerPulse · ${host}`;

  const cpu = clamp(snap.cpu.usage_percent);
  $("mini-cpu").textContent = `${Math.round(cpu)}%`;
  const cpuBar = $("mini-cpu-bar");
  cpuBar.style.width = `${cpu}%`;
  cpuBar.dataset.tone = toneForPercent(cpu, 75, 90);

  const mem = snap.memory || {};
  const total = Number(mem.total_gib);
  const used = Number(mem.used_gib);
  const free = (Number.isFinite(total) && Number.isFinite(used)) ? Math.max(0, total - used) : NaN;
  const memPct = clamp(mem.percent);
  $("mini-ram").textContent = Number.isFinite(free) ? `${nf1.format(free)} GiB` : "—";
  const ramBar = $("mini-ram-bar");
  ramBar.style.width = `${memPct}%`;
  ramBar.dataset.tone = toneForPercent(memPct, 75, 90);
  $("mini-ram").title = `RAM libre: ${Number.isFinite(free) ? fmtGiB(free) : "—"} · Usada: ${fmtGiB(used)} de ${fmtGiB(total)}`;

  const disks = snap.disks || {};
  const internal = disks.internal || {};
  const ext = disks.external || {};
  const iTotal = Number(internal.total_gib);
  const iUsed = Number(internal.used_gib);
  const iFree = (Number.isFinite(iTotal) && Number.isFinite(iUsed)) ? Math.max(0, iTotal - iUsed) : NaN;
  const iPct = clamp(internal.percent);
  $("mini-disk").textContent = Number.isFinite(iFree) ? `${nf1.format(iFree)} GB` : "—";
  const diskBar = $("mini-disk-bar");
  diskBar.style.width = `${iPct}%`;
  diskBar.dataset.tone = toneForPercent(iPct, 80, 92);
  $("mini-disk").title = `Disco interno libre: ${Number.isFinite(iFree) ? nf1.format(iFree) + " GiB" : "—"} · ${Math.round(iPct)}% usado`;

  const dot = $("disk-ext-dot");
  if (ext && ext.mounted) {
    const ep = clamp(ext.percent);
    const eTone = toneForPercent(ep, 85, 95);
    dot.dataset.tone = eTone === "ok" ? "ok" : eTone; // ok => subtle
    dot.title = `Disco externo montado (${ext.mount_point || "/mnt/disco_externo"}) · ${Math.round(ep)}% usado`;
    dot.setAttribute("aria-label", dot.title);
  } else {
    dot.dataset.tone = "warn";
    dot.title = `Disco externo no montado (${(ext && ext.mount_point) || "/mnt/disco_externo"})`;
    dot.setAttribute("aria-label", dot.title);
  }

  const up = Math.max(0, Number(snap.uptime_seconds) || 0);
  $("uptime-inline").textContent = `uptime ${fmtUptime(up)}`;
  $("uptime-inline").title = `Tiempo activo: ${fmtUptime(up)}`;

  // bookmarks copy values
  const lan = typeof snap.lan_ip === "string" ? snap.lan_ip.trim() : "";
  const ts = typeof snap.tailscale_ip === "string" ? snap.tailscale_ip.trim() : "";
  $("bookmark-lan").textContent = lan || "no disponible";
  $("bookmark-ts").textContent = ts || "no disponible";
  $("copy-lan").dataset.copyValue = lan;
  $("copy-ts").dataset.copyValue = ts;
  $("copy-lan").disabled = !lan;
  $("copy-ts").disabled = !ts;
  const sshTarget = lan || ts || host;
  $("bookmark-ssh").textContent = `ssh ${sshTarget}`;
  $("copy-ssh").dataset.copyValue = `ssh ${sshTarget}`;
}

/* services */
function serviceIconInfo(service) {
  const id = String(service.id || "").toLowerCase();
  const nameKey = normalizeKey(service.name);
  const mapped = SERVICE_ICON_MAP[id] || SERVICE_ICON_MAP[nameKey] || null;
  const fallback = SERVICE_ICON_MAP[normalizeKey(id)] || mapped;
  const file = fallback || normalizeKey(service.name) || "application-default";
  return { url: SERVICE_ICON_BASE + encodeURIComponent(file) + ".png", letter: (service.name || "?").trim().charAt(0).toUpperCase() || "?" };
}

function serviceDesc(service) {
  const id = String(service.id || "").toLowerCase();
  if (SERVICE_DESC[id]) return SERVICE_DESC[id];
  const byName = SERVICE_DESC[normalizeKey(service.name)];
  if (byName) return byName;
  const d = typeof service.description === "string" ? service.description.trim() : "";
  return d || "Servicio";
}

function serviceGroupKey(service) {
  const id = String(service.id || "").toLowerCase();
  const g = SERVICE_GROUP[id] || SERVICE_GROUP[normalizeKey(service.name)];
  if (g) return g;
  const raw = String(service.group || "").toLowerCase();
  if (raw.includes("multimedia") || raw.includes("archivo")) return "media";
  if (raw.includes("juego")) return "games";
  return "admin";
}

function healthView(service) {
  const h = service && service.health && typeof service.health === "object" ? service.health : {};
  const state = h.state || "unknown";
  if (state === "up") return { label: "OK", tone: "ok" };
  if (state === "degraded") return { label: "WARN", tone: "warn" };
  if (state === "down") return { label: "OFF", tone: "err" };
  if (!service.health_url) return { label: "LINK", tone: "neutral" };
  if (h.checked_at === null || h.checked_at === undefined) return { label: "…", tone: "neutral" };
  return { label: "N/A", tone: "neutral" };
}

function hostFromUrl(url) {
  try { return new URL(String(url).replace("{host}", window.location.hostname || "serverone.local")).hostname; } catch { return window.location.hostname || "serverone.local"; }
}
function resolveServiceUrl(raw) {
  const host = window.location.hostname || "serverone.local";
  if (typeof raw !== "string" || !raw.trim()) return "#";
  try {
    const u = new URL(raw.trim().replace(/\{host\}/g, host));
    if (u.protocol !== "http:" && u.protocol !== "https:") return "#";
    return u.href;
  } catch { return "#"; }
}

function findMatchingContainer(service) {
  const containers = state.docker && Array.isArray(state.docker.containers) ? state.docker.containers : [];
  if (!containers.length) return null;
  const sid = normalizeKey(service.id);
  const sname = normalizeKey(service.name);
  const candidates = [sid, sname].filter(Boolean);
  // explicit aliases
  const alias = {
    immich: ["immich-server", "immich_server", "immich"],
    crafty: ["crafty", "crafty-controller", "crafty_controller"],
    portainer: ["portainer"],
    npm: ["nginx-proxy-manager", "npm", "nginxproxymanager"],
    pihole: ["pihole"],
    "uptime-kuma": ["uptime-kuma", "uptime_kuma"],
    ntfy: ["ntfy"],
    "barberia-app": ["barberia", "barberia-app", "barberia_app"],
  }[sid] || candidates;
  for (const c of containers) {
    const cname = normalizeKey(c.name);
    const cid = String(c.id || "").toLowerCase();
    if (!cname && !cid) continue;
    for (const a of alias) {
      const na = normalizeKey(a);
      if (!na) continue;
      if (cname === na || cname.includes(na) || na.includes(cname)) return c;
    }
  }
  return null;
}

function serviceCardMarkup(service) {
  const name = String(service.name || "Servicio").trim() || "Servicio";
  const id = String(service.id || name);
  const desc = serviceDesc(service);
  const href = resolveServiceUrl(service.url);
  const hv = healthView(service);
  const icon = serviceIconInfo(service);
  const container = findMatchingContainer(service);
  const restartId = container ? String(container.id || "") : "";
  const restartName = container ? String(container.name || name) : name;
  const protectedContainer = container && container.protected;
  const restarting = state.restart.pending && state.restart.id && restartId && state.restart.id === restartId;
  const actionHtml = restartId
    ? `<button class="service-action" type="button" data-action="restart" data-id="${esc(restartId)}" data-name="${esc(restartName)}" ${protectedContainer ? "disabled" : ""} title="${protectedContainer ? "Contenedor protegido" : "Reiniciar contenedor"}" aria-label="Reiniciar ${esc(name)}">
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" class="${restarting ? "spin" : ""}"><path d="M20 7v5h-5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M20 12a8 8 0 1 1-2.34-5.66L20 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
        <span>${protectedContainer ? "Protegido" : (restarting ? "Reiniciando…" : "Reiniciar")}</span>
      </button>`
    : `<span class="service-action" aria-hidden="true" style="pointer-events:none"></span>`;

  const inner = `
    <div class="service-icon-wrap">
      <img class="service-icon" src="${esc(icon.url)}" alt="" loading="lazy" decoding="async"
           onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">
      <span class="service-icon-fallback" style="display:none">${esc(icon.letter)}</span>
    </div>
    <div class="service-body">
      <div class="service-name" title="${esc(name)}">${esc(name)}</div>
      <div class="service-desc" title="${esc(desc)}">${esc(desc)}</div>
    </div>
    <div class="service-meta">
      <span class="status-badge" data-tone="${hv.tone}" aria-label="Estado: ${esc(hv.label)}"><span class="status-dot" aria-hidden="true"></span>${esc(hv.label)}</span>
    </div>
    ${actionHtml}
  `;

  const tag = href !== "#" ? "a" : "div";
  const attrs = href !== "#" ? `href="${esc(href)}" target="_blank" rel="noopener noreferrer"` : `role="article"`;
  return `<${tag} class="service-card" data-service-id="${esc(id)}" data-name="${esc(normalizeKey(name))}" data-desc="${esc(normalizeKey(desc))}" ${attrs}>${inner}</${tag}>`;
}

function renderServices() {
  const list = state.services && Array.isArray(state.services.services) ? state.services.services : [];
  const q = normalizeKey(state.search);
  const buckets = { media: [], games: [], admin: [] };
  for (const s of list) {
    const name = normalizeKey(s.name);
    const desc = normalizeKey(serviceDesc(s));
    const id = normalizeKey(s.id);
    if (q && !(name.includes(q) || desc.includes(q) || id.includes(q))) continue;
    const g = serviceGroupKey(s);
    (buckets[g] || buckets.admin).push(s);
  }
  const renderBucket = (id, items) => {
    const el = $(id);
    el.innerHTML = items.length ? items.map(serviceCardMarkup).join("") : `<div class="empty-filter" style="margin:0">Sin servicios.</div>`;
  };
  renderBucket("services-media", buckets.media);
  renderBucket("services-games", buckets.games);
  renderBucket("services-admin", buckets.admin);
  const totalVisible = buckets.media.length + buckets.games.length + buckets.admin.length;
  $("services-empty").hidden = !(q && totalVisible === 0);

  // summary
  const all = list;
  const up = all.filter((s) => s && s.health && s.health.state === "up").length;
  const down = all.filter((s) => s && s.health && s.health.state === "down").length;
  let summary = `${all.length} servicios`;
  if (all.length) {
    summary = down > 0 ? `${down} caído${down === 1 ? "" : "s"} · ${up}/${all.length} en línea` : `${up}/${all.length} en línea`;
  }
  $("services-summary").textContent = summary;
  $("services-meta").textContent = state.services && state.services.updated_at ? `Salud: ${fmtRelative(state.services.updated_at)}` : "";
  $("services-empty").textContent = q ? `No hay servicios que coincidan con “${state.search.trim()}”.` : "No hay servicios.";
}

function applyServices(snap) {
  if (!snap || !Array.isArray(snap.services)) throw new Error("invalid services");
  state.services = snap;
  const sig = JSON.stringify(snap.services.map((s) => [s.id, s.name, s.url, s.description, s.group, s.icon, s.health && s.health.state, s.health && s.health.http_status, s.health && s.health.checked_at]));
  if (sig !== state.signatures.services || state._forceServicesRender) {
    state.signatures.services = sig;
    state._forceServicesRender = false;
    renderServices();
  } else {
    // update summary/time even if structure unchanged
    const list = snap.services;
    const up = list.filter((s) => s && s.health && s.health.state === "up").length;
    const down = list.filter((s) => s && s.health && s.health.state === "down").length;
    $("services-summary").textContent = list.length ? (down > 0 ? `${down} caído${down === 1 ? "" : "s"} · ${up}/${list.length} en línea` : `${up}/${list.length} en línea`) : "Sin servicios";
    $("services-meta").textContent = snap.updated_at ? `Salud: ${fmtRelative(snap.updated_at)}` : "";
    // also refresh badges in place without rebuilding if possible
    updateServiceBadges();
  }
  renderAlert();
}

function updateServiceBadges() {
  const list = state.services && Array.isArray(state.services.services) ? state.services.services : [];
  for (const s of list) {
    const el = document.querySelector(`.service-card[data-service-id="${CSS.escape(String(s.id || ""))}"] .status-badge`);
    if (!el) continue;
    const hv = healthView(s);
    el.dataset.tone = hv.tone;
    el.innerHTML = `<span class="status-dot" aria-hidden="true"></span>${esc(hv.label)}`;
  }
}

/* docker */
function containerTone(c) {
  const st = String(c.state || "").toLowerCase();
  const health = String(c.health || "").toLowerCase();
  if (health === "unhealthy" || st === "dead") return "err";
  if (st === "running") return health === "starting" ? "warn" : "ok";
  if (st === "restarting" || st === "paused" || st === "created") return "warn";
  return "neutral";
}
function containerLabel(c) {
  const st = String(c.state || "").toLowerCase();
  if (st === "running") return "Activo";
  if (st === "exited") return "Detenido";
  if (st === "restarting") return "Reiniciando";
  if (st === "paused") return "Pausado";
  if (st === "dead") return "Caído";
  if (st === "created") return "Creado";
  return st || "Desconocido";
}
function dockerMatchesQuery(c, q) {
  if (!q) return true;
  const hay = [c.name, c.image, c.status, c.state, c.id].map((v) => normalizeKey(v)).join(" ");
  return hay.includes(q);
}
function renderDocker() {
  const list = state.docker && Array.isArray(state.docker.containers) ? state.docker.containers : [];
  const q = normalizeKey(state.search);
  const counts = { all: list.length, running: 0, stopped: 0 };
  for (const c of list) { if (String(c.state).toLowerCase() === "running") counts.running++; else counts.stopped++; }
  $("f-all").textContent = String(counts.all);
  $("f-running").textContent = String(counts.running);
  $("f-stopped").textContent = String(counts.stopped);

  let filtered = list.filter((c) => dockerMatchesQuery(c, q));
  if (state.dockerFilter === "running") filtered = filtered.filter((c) => String(c.state).toLowerCase() === "running");
  if (state.dockerFilter === "stopped") filtered = filtered.filter((c) => String(c.state).toLowerCase() !== "running");

  const el = $("docker-list");
  if (!list.length && !state.errors.docker) {
    el.innerHTML = `<div class="empty-state">No hay contenedores para mostrar.</div>`;
  } else if (!filtered.length) {
    el.innerHTML = `<div class="empty-state">${q ? `Ningún contenedor coincide con “${esc(state.search.trim())}”.` : "No hay contenedores en este filtro."}</div>`;
  } else {
    el.innerHTML = filtered.map((c) => {
      const name = String(c.name || c.id || "contenedor");
      const image = String(c.image || "—");
      const status = String(c.status || c.state || "—");
      const tone = containerTone(c);
      const label = containerLabel(c);
      const id = String(c.id || "");
      const isProtected = Boolean(c.protected);
      const busy = state.restart.pending && state.restart.id === id;
      const action = isProtected
        ? `<span class="docker-note" title="Protegido">Protegido</span>`
        : `<button class="btn-restart" type="button" data-action="restart" data-id="${esc(id)}" data-name="${esc(name)}" ${busy ? "disabled" : ""} aria-label="Reiniciar ${esc(name)}">
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" class="${busy ? "spin" : ""}"><path d="M20 7v5h-5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M20 12a8 8 0 1 1-2.34-5.66L20 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
            <span>${busy ? "Reiniciando…" : "Reiniciar"}</span>
          </button>`;
      return `<div class="docker-row" data-container-id="${esc(id)}">
        <div class="docker-name-wrap">
          <div class="docker-name" title="${esc(name)}">${esc(name)}</div>
          <div class="docker-image" title="${esc(image)}">${esc(image)}</div>
        </div>
        <div class="docker-meta" title="${esc(status)}">${esc(status)}</div>
        <div class="docker-status"><span class="pill" data-tone="${tone}"><span class="dot" aria-hidden="true"></span>${esc(label)}</span></div>
        <div class="docker-actions">${action}</div>
      </div>`;
    }).join("");
  }

  const parts = [];
  parts.push(`${counts.running}/${counts.all} activos`);
  if (counts.stopped > 0) parts.push(`${counts.stopped} detenido${counts.stopped === 1 ? "" : "s"}`);
  $("docker-summary-pill").textContent = counts.all ? parts.join(" · ") : "Docker: —";
  $("docker-subtitle").textContent = state.dockerUpdatedAt ? `Actualizado ${fmtRelative(state.dockerUpdatedAt)}` : "Estado Docker en vivo.";
}

function applyDocker(snap) {
  if (!snap || !Array.isArray(snap.containers)) throw new Error("invalid docker");
  state.docker = snap;
  state.dockerUpdatedAt = Math.floor(Date.now() / 1000);
  const sig = JSON.stringify(snap.containers.map((c) => [c.id, c.name, c.image, c.state, c.health, c.status, c.protected]));
  if (sig !== state.signatures.docker || state._forceDockerRender) {
    state.signatures.docker = sig;
    state._forceDockerRender = false;
    // docker change may affect service restart buttons (name/id match) so rerender services
    state._forceServicesRender = true;
    if (state.services) renderServices();
  }
  renderDocker();
  $("docker-error").hidden = true;
  $("docker-error").textContent = "";
}

/* backups */
function parseBackupStatus(entry) {
  const s = String((entry && (entry.status || entry.level || entry.result)) || "").toLowerCase();
  if (s.includes("ok") || s.includes("success") || s.includes("exito") || s.includes("éxito")) return "ok";
  if (s.includes("err") || s.includes("fail") || s.includes("fall")) return "err";
  // heuristic from message
  const m = String((entry && (entry.message || entry.msg || entry.line)) || "").toLowerCase();
  if (m.includes("error") || m.includes("falló") || m.includes("fail")) return "err";
  if (m.includes("ok") || m.includes("complet") || m.includes("success") || m.includes("correct")) return "ok";
  return "neutral";
}
function backupMsg(entry) {
  if (!entry) return "—";
  return String(entry.message || entry.msg || entry.line || entry.status || "—");
}
function backupTime(entry) {
  if (!entry) return "";
  return String(entry.timestamp || entry.time || entry.date || "");
}
function renderBackups() {
  const snap = state.backups;
  const el = $("backups-body");
  if (!snap) { el.innerHTML = `<div class="empty-state">Sin datos.</div>`; return; }
  if (snap.available === false) {
    const err = snap.error ? esc(String(snap.error)) : "backup.log no disponible.";
    el.innerHTML = `<div class="backup-summary"><div class="backup-summary-label">Estado</div><div class="backup-summary-msg">No se pudo leer el registro de backups.</div><div class="backup-summary-time">${err}</div></div>`;
    $("backups-summary-pill").textContent = "Backups: N/D";
    return;
  }
  const entries = Array.isArray(snap.entries) ? snap.entries : [];
  const last = snap.last || entries[0] || null;
  const lastTone = parseBackupStatus(last);
  const lastLabel = lastTone === "ok" ? "Último backup: OK" : lastTone === "err" ? "Último backup: error" : "Último backup";
  $("backups-summary-pill").textContent = lastTone === "ok" ? "Backup OK" : lastTone === "err" ? "Backup error" : (entries.length ? "Backups" : "Sin backups");

  const summary = last ? `
    <div class="backup-summary">
      <div class="backup-summary-top">
        <span class="backup-summary-label">${esc(lastLabel)}</span>
        <span class="pill" data-tone="${lastTone}"><span class="dot" aria-hidden="true"></span>${lastTone === "ok" ? "OK" : lastTone === "err" ? "ERROR" : "INFO"}</span>
      </div>
      <div class="backup-summary-msg">${esc(backupMsg(last))}</div>
      <div class="backup-summary-time">${esc(backupTime(last))}</div>
    </div>` : `<div class="backup-summary"><div class="backup-summary-msg">No hay registros de backup todavía.</div></div>`;

  const items = entries.slice(0, 8).map((e) => {
    const tone = parseBackupStatus(e);
    return `<div class="backup-item">
      <span class="backup-dot" data-tone="${tone}" aria-hidden="true"></span>
      <div class="backup-item-main">
        <div class="backup-item-msg">${esc(backupMsg(e))}</div>
        <span class="backup-item-time">${esc(backupTime(e))}</span>
      </div>
    </div>`;
  }).join("");

  el.innerHTML = summary + (items ? `<div class="backup-list" aria-label="Historial de backups">${items}</div>` : "");
}

function applyBackups(snap) {
  if (!snap || typeof snap !== "object") throw new Error("invalid backups");
  state.backups = snap;
  const sig = JSON.stringify({ a: snap.available, e: snap.error, l: snap.last, n: Array.isArray(snap.entries) ? snap.entries.length : 0, f: Array.isArray(snap.entries) && snap.entries[0] ? (snap.entries[0].timestamp || snap.entries[0].message) : null });
  if (sig !== state.signatures.backups) { state.signatures.backups = sig; renderBackups(); }
}

/* errors / alert */
function renderAlert() {
  const msgs = [];
  if (state.errors.system) msgs.push(`Sistema: ${state.errors.system}`);
  if (state.errors.services) msgs.push(`Servicios: ${state.errors.services}`);
  if (state.services && state.services.config_warning) msgs.push(String(state.services.config_warning));
  const el = $("alert-bar");
  if (!msgs.length) { el.hidden = true; el.textContent = ""; return; }
  el.hidden = false;
  el.dataset.tone = "warn";
  el.textContent = msgs.join(" · ");
}
function applyError(key) {
  if (key === "docker") {
    $("docker-error").hidden = false;
    $("docker-error").textContent = state.errors.docker || "Error al cargar contenedores.";
    if (!state.docker) $("docker-summary-pill").textContent = "Docker: error";
    renderDocker();
  } else if (key === "backups") {
    $("backups-summary-pill").textContent = "Backups: error";
    renderBackups();
  } else if (key === "services") {
    renderAlert();
  } else if (key === "system") {
    // non-fatal; keep old values visible
  }
  updateOverall();
}

/* restart dialog */
function openRestartDialog(id, name) {
  if (!id) return;
  state.restart.id = id;
  state.restart.name = name || id;
  state.restart.pending = false;
  $("restart-name").textContent = state.restart.name;
  $("restart-error").hidden = true;
  $("restart-error").textContent = "";
  $("restart-confirm").disabled = false;
  $("restart-confirm").textContent = "Reiniciar";
  const dlg = $("restart-dialog");
  if (typeof dlg.showModal === "function") dlg.showModal();
  else dlg.setAttribute("open", "");
}
function closeRestartDialog(force) {
  if (state.restart.pending && !force) return;
  const dlg = $("restart-dialog");
  if (dlg.open && typeof dlg.close === "function") dlg.close();
  else dlg.removeAttribute("open");
  if (!state.restart.pending) { state.restart.id = null; state.restart.name = null; }
}
async function confirmRestart() {
  const id = state.restart.id;
  const name = state.restart.name;
  if (!id || state.restart.pending) return;
  state.restart.pending = true;
  $("restart-confirm").disabled = true;
  $("restart-confirm").textContent = "Reiniciando…";
  $("restart-error").hidden = true;
  renderDocker();
  state._forceServicesRender = true; renderServices();
  try {
    await apiFetch(`/api/docker/${encodeURIComponent(id)}/restart`, { method: "POST", timeoutMs: 20000, headers: { "X-Requested-With": "ServerPulse" } });
    showToast(`“${name}” se está reiniciando.`, "ok");
    closeRestartDialog(true);
    state.restart.pending = false;
    await pollNow();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) { handleUnauthorized(); return; }
    $("restart-error").hidden = false;
    $("restart-error").textContent = err.message || "No se pudo reiniciar el contenedor.";
    state.restart.pending = false;
    $("restart-confirm").disabled = false;
    $("restart-confirm").textContent = "Reiniciar";
  } finally {
    state._forceServicesRender = true; renderServices();
    renderDocker();
  }
}

/* interactions */
function bindUI() {
  $("pin-form").addEventListener("submit", handlePinSubmit);
  $("boot-retry").addEventListener("click", () => { hideBootError(); bootstrap(); });
  $("logout-btn").addEventListener("click", handleLogout);

  $("global-search").addEventListener("input", (e) => {
    state.search = e.target.value || "";
    state._forceServicesRender = true;
    renderServices();
    renderDocker();
  });
  $("global-search").addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.target.value = ""; state.search = ""; state._forceServicesRender = true; renderServices(); renderDocker(); e.target.blur(); }
  });
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === "k" || e.key === "K")) {
      e.preventDefault();
      const inp = $("global-search");
      inp.focus();
      inp.select();
    }
    if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const tag = (document.activeElement && document.activeElement.tagName) || "";
      if (tag !== "INPUT" && tag !== "TEXTAREA" && !document.activeElement?.isContentEditable) {
        e.preventDefault(); $("global-search").focus();
      }
    }
  });

  document.querySelectorAll(".filter-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.dockerFilter = btn.dataset.filter || "all";
      document.querySelectorAll(".filter-tab").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      renderDocker();
    });
  });

  // delegated restart action (services + docker)
  document.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action='restart']");
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    if (btn.disabled) return;
    openRestartDialog(btn.dataset.id, btn.dataset.name);
  });

  $("restart-cancel").addEventListener("click", () => closeRestartDialog(false));
  $("restart-confirm").addEventListener("click", confirmRestart);
  $("restart-dialog").addEventListener("cancel", (e) => { if (state.restart.pending) e.preventDefault(); });

  $("copy-lan").addEventListener("click", () => handleCopy($("copy-lan"), $("copy-lan").dataset.copyValue, "IP LAN"));
  $("copy-ts").addEventListener("click", () => handleCopy($("copy-ts"), $("copy-ts").dataset.copyValue, "IP Tailscale"));
  $("copy-ssh").addEventListener("click", () => handleCopy($("copy-ssh"), $("copy-ssh").dataset.copyValue, "Comando SSH"));

  // refresh "hace X" labels periodically
  window.setInterval(() => {
    if (state.lastSync) $("last-sync").textContent = `Actualizado ${fmtClock(state.lastSync)}`;
    if (state.services && state.services.updated_at) $("services-meta").textContent = `Salud: ${fmtRelative(state.services.updated_at)}`;
    if (state.dockerUpdatedAt) $("docker-subtitle").textContent = `Actualizado ${fmtRelative(state.dockerUpdatedAt)}`;
  }, 15000);

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.authenticated) { pollNow(); }
  });
}

async function handleCopy(btn, value, label) {
  if (!value) { showToast(`${label} no disponible.`, "err"); return; }
  const ok = await copyText(value);
  showToast(ok ? `${label} copiado.` : `No se pudo copiar.`, ok ? "ok" : "err");
}

async function handlePinSubmit(e) {
  e.preventDefault();
  if (state.pinBusy) return;
  const pin = $("pin-input").value;
  if (!pin) {
    $("pin-error").hidden = false;
    $("pin-error").textContent = "Ingresá el PIN.";
    return;
  }
  state.pinBusy = true;
  $("pin-submit").disabled = true;
  $("pin-submit").textContent = "Ingresando…";
  $("pin-error").hidden = true;
  try {
    await apiFetch("/api/auth/login", { method: "POST", body: JSON.stringify({ pin }), timeoutMs: 8000 });
    $("pin-input").value = "";
    state.pinRequired = true;
    unlockApp();
    startPolling();
  } catch (err) {
    $("pin-error").hidden = false;
    $("pin-error").textContent = err.message || "No se pudo iniciar sesión.";
    $("pin-input").focus();
    $("pin-input").select();
  } finally {
    state.pinBusy = false;
    $("pin-submit").disabled = false;
    $("pin-submit").textContent = "Ingresar";
  }
}

async function handleLogout() {
  try { await apiFetch("/api/auth/logout", { method: "POST", timeoutMs: 5000 }); } catch {}
  state.services = null; state.docker = null; state.system = null; state.backups = null;
  state.signatures = { services: "", docker: "", backups: "" };
  showPinGate();
}

function init() {
  // platform hint
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  $("search-kbd").textContent = isMac ? "⌘ K" : "Ctrl K";
  bindUI();
  bootstrap();
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();
