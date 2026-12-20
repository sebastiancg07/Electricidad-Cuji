/**
 * PowerWatch IoT — Electricidad Cují (Versión 3.0)
 * Monitoreo Comunitario de Red Eléctrica con:
 * - Dead Man's Switch anti-falsos positivos (WAITING_ESP32 90s)
 * - Detección inteligente: Corte Eléctrico vs Caída de Internet (vía uptime del ESP32)
 * - Alertas confiables por Telegram (reintentos + cola de respaldo) y Web Push nativo (PWA)
 * - Persistencia dual automática: PostgreSQL (Supabase/Neon/Render) o state.json local
 * - Analítica histórica: promedio de cortes, hora estimada de retorno y gráfico de 7 días
 * - Configuración de canal comunitario y patrocinios por variables de entorno
 */

require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');
const webpush = require('web-push');

const app = express();
const PORT = process.env.PORT || 3000;
const PING_SECRET_KEY = process.env.PING_SECRET_KEY || 'clave_secreta_por_defecto';
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';
const TELEGRAM_CHANNEL_ID = process.env.TELEGRAM_CHANNEL_ID || '';
const DATABASE_URL = process.env.DATABASE_URL || '';

// Configuración comunitaria y de monetización (editable desde variables de entorno en Render)
const PUBLIC_CONFIG = {
  siteTitle: process.env.SITE_TITLE || 'Electricidad Cují',
  sectorId: process.env.SECTOR_ID || 'el-cuji',
  sectorName: process.env.SECTOR_NAME || 'El Cují',
  telegramChannelUrl: process.env.TELEGRAM_CHANNEL_URL || '',
  whatsappChannelUrl: process.env.WHATSAPP_CHANNEL_URL || '',
  contactWhatsapp: (process.env.CONTACT_WHATSAPP || '').replace(/[^0-9]/g, ''),
  sponsor: {
    name: process.env.SPONSOR_NAME || '',
    text: process.env.SPONSOR_TEXT || '',
    url: process.env.SPONSOR_URL || '',
    cta: process.env.SPONSOR_CTA || 'Visitar'
  },
  support: {
    text: process.env.SUPPORT_TEXT || '',
    details: process.env.SUPPORT_DETAILS || ''
  }
};
const SPONSOR_TELEGRAM_FOOTER = process.env.SPONSOR_TELEGRAM_FOOTER || '';

// Períodos de tolerancia (en segundos)
const GRACE_PERIOD_SECONDS = parseInt(process.env.GRACE_PERIOD_SECONDS, 10) || 180; // 3 minutos en operación normal
const BOOT_GRACE_PERIOD_SECONDS = 90; // 90 segundos al arrancar el contenedor antes de declarar corte
const MAX_HISTORY_LOGS = 200; // ~3 meses de eventos

// Zona Horaria Oficial (Venezuela UTC-4, sin horario de verano)
const TIMEZONE = 'America/Caracas';
const VE_OFFSET_MS = -4 * 60 * 60 * 1000;

// Marca de tiempo exacta del arranque del servidor
const serverBootTime = Date.now();

// Archivo local de persistencia (fallback si no hay DATABASE_URL)
const STATE_FILE = path.join(__dirname, 'state.json');

// =========================================================================
// UTILIDADES DE FECHA Y FORMATO (VENEZUELA UTC-4)
// =========================================================================

function getVenezuelaDayString(dateInput = Date.now()) {
  const d = new Date(dateInput);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(d);
}

function getVenezuelaHour(dateInput = Date.now()) {
  const veDate = new Date(dateInput + VE_OFFSET_MS);
  return veDate.getUTCHours();
}

function formatDateTime(dateInput) {
  if (!dateInput) return 'Sin registro';
  const d = new Date(dateInput);
  return d.toLocaleString('es-VE', {
    timeZone: TIMEZONE,
    hour12: true,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  });
}

function formatTimeShort(dateInput) {
  if (!dateInput) return '--:--';
  const d = new Date(dateInput);
  return d.toLocaleTimeString('es-VE', {
    timeZone: TIMEZONE,
    hour12: true,
    hour: '2-digit',
    minute: '2-digit'
  });
}

function formatDuration(totalSeconds) {
  if (totalSeconds < 60) {
    return `${Math.max(0, Math.floor(totalSeconds))} seg`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = Math.floor(totalSeconds % 60);

  const parts = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);

  return parts.join(' ');
}

function formatDurationShort(totalSeconds) {
  if (totalSeconds < 60) {
    return `${Math.max(0, Math.floor(totalSeconds))}s`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.round((totalSeconds % 3600) / 60);
  if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h`;
  return `${minutes}m`;
}

function getStartOfDayVenezuela(dayStr = getVenezuelaDayString()) {
  return new Date(`${dayStr}T00:00:00-04:00`).getTime();
}

function parseTimeToTimestamp(timeString, dateString = null) {
  if (!timeString || typeof timeString !== 'string') return null;
  const targetDay = dateString || getVenezuelaDayString();

  const clean = timeString.trim().toLowerCase();
  const isPM = clean.includes('pm') || clean.includes('p.m.') || clean.includes('p. m.');
  const isAM = clean.includes('am') || clean.includes('a.m.') || clean.includes('a. m.');

  const timeOnly = clean.replace(/[^0-9:]/g, '');
  const parts = timeOnly.split(':');
  if (parts.length < 2) return null;

  let hours = parseInt(parts[0], 10);
  const minutes = parseInt(parts[1], 10);
  const seconds = parts[2] ? parseInt(parts[2], 10) : 0;

  if (isNaN(hours) || isNaN(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return null;
  }

  if (isPM && hours < 12) hours += 12;
  if (isAM && hours === 12) hours = 0;

  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');

  const isoStr = `${targetDay}T${hh}:${mm}:${ss}-04:00`;
  const timestamp = new Date(isoStr).getTime();
  return isNaN(timestamp) ? null : timestamp;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// =========================================================================
// ESTADO EN MEMORIA Y PERSISTENCIA DUAL (PostgreSQL o state.json)
// =========================================================================

let state = {
  status: 'WAITING_ESP32', // PROHIBIDO asumir UP al arrancar
  stateStartTime: serverBootTime,
  lastPingTime: null,
  outageStartTime: null,
  wasDownBeforeRestart: false,
  currentDay: getVenezuelaDayString(),
  pingsToday: 0,
  outagesToday: 0,
  totalDowntimeSecondsToday: 0,
  historyLogs: [],
  lastTelegramStatus: null,
  pendingTelegramQueue: [],
  deviceTelemetry: null, // { uptimeSeconds, resetReason, rssi, voltage, updatedAt }
  pushSubscriptions: [], // Suscripciones Web Push PWA
  vapidKeys: null, // { publicKey, privateKey } si se autogeneran
  lastWeeklyReportDate: null // YYYY-MM-DD del último resumen semanal enviado
};

let dbPool = null;
let storageMode = 'local_file'; // 'postgresql' | 'local_file'
let storageReady = false;
let dbPersistTimer = null;
let pushEnabled = false;
let activeVapidPublicKey = '';

function applyLoadedState(saved) {
  if (!saved || typeof saved !== 'object') return;
  const today = getVenezuelaDayString();
  const isSameDay = (saved.currentDay === today);
  const hadPreviousOutage = (saved.status === 'DOWN' || Boolean(saved.outageStartTime));

  state = {
    ...state,
    pingsToday: isSameDay ? (saved.pingsToday || 0) : 0,
    outagesToday: isSameDay ? (saved.outagesToday || 0) : 0,
    totalDowntimeSecondsToday: isSameDay ? (saved.totalDowntimeSecondsToday || 0) : 0,
    historyLogs: Array.isArray(saved.historyLogs) ? saved.historyLogs.slice(0, MAX_HISTORY_LOGS) : [],
    lastTelegramStatus: saved.lastTelegramStatus || null,
    pendingTelegramQueue: Array.isArray(saved.pendingTelegramQueue) ? saved.pendingTelegramQueue : [],
    deviceTelemetry: saved.deviceTelemetry || null,
    pushSubscriptions: Array.isArray(saved.pushSubscriptions) ? saved.pushSubscriptions : [],
    vapidKeys: saved.vapidKeys || null,
    lastWeeklyReportDate: saved.lastWeeklyReportDate || null,
    outageStartTime: hadPreviousOutage ? saved.outageStartTime : null,
    wasDownBeforeRestart: hadPreviousOutage,
    currentDay: today,
    // NUNCA asumir UP al iniciar
    status: 'WAITING_ESP32',
    stateStartTime: serverBootTime,
    lastPingTime: null
  };
}

function persistStateLocal() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf-8');
  } catch (err) {
    console.warn('⚠️ Error al persistir state.json:', err.message);
  }
}

async function flushStateToPostgres() {
  if (!dbPool) return;
  try {
    await dbPool.query(
      `INSERT INTO powerwatch_kv (key, value, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      ['main_state', JSON.stringify(state)]
    );
  } catch (err) {
    console.warn('⚠️ Error al guardar estado en PostgreSQL:', err.message);
  }
}

// Guardar estado: siempre en state.json local; solo escribir a PostgreSQL en eventos importantes
// para permitir que Neon Free entre en scale-to-zero y no consuma horas innecesariamente.
function persistState(syncToDb = true) {
  persistStateLocal();
  if (!syncToDb || !dbPool) return;

  // Agrupar escrituras muy cercanas (ej. addHistoryEvent + updateHistoryTelegramStatus)
  if (dbPersistTimer) {
    clearTimeout(dbPersistTimer);
  }
  dbPersistTimer = setTimeout(() => {
    dbPersistTimer = null;
    flushStateToPostgres().catch(() => {});
  }, 1200);
}

function setupWebPush() {
  try {
    const envPublic = (process.env.VAPID_PUBLIC_KEY || '').trim();
    const envPrivate = (process.env.VAPID_PRIVATE_KEY || '').trim();
    const subject = process.env.VAPID_SUBJECT || 'mailto:admin@electricidad-cuji.local';

    let publicKey = envPublic;
    let privateKey = envPrivate;

    if (!publicKey || !privateKey) {
      if (state.vapidKeys && state.vapidKeys.publicKey && state.vapidKeys.privateKey) {
        publicKey = state.vapidKeys.publicKey;
        privateKey = state.vapidKeys.privateKey;
      } else {
        const generated = webpush.generateVAPIDKeys();
        publicKey = generated.publicKey;
        privateKey = generated.privateKey;
        state.vapidKeys = { publicKey, privateKey };
        persistState(true);
        console.log('🔑 [WEB PUSH] Claves VAPID generadas automáticamente.');
        console.log('💡 [WEB PUSH] Tip: Para conservar suscripciones tras reinicios sin BD, configura VAPID_PUBLIC_KEY y VAPID_PRIVATE_KEY en Render.');
      }
    }

    webpush.setVapidDetails(subject, publicKey, privateKey);
    activeVapidPublicKey = publicKey;
    pushEnabled = true;
    console.log(`🔔 [WEB PUSH] Habilitado (${state.pushSubscriptions.length} suscriptores activos).`);
  } catch (err) {
    pushEnabled = false;
    console.warn('⚠️ [WEB PUSH] No se pudo inicializar:', err.message);
  }
}

async function initStorage() {
  // 1. Intentar PostgreSQL si DATABASE_URL está configurado
  if (DATABASE_URL) {
    try {
      const isLocal = DATABASE_URL.includes('localhost') || DATABASE_URL.includes('127.0.0.1');
      dbPool = new Pool({
        connectionString: DATABASE_URL,
        ssl: isLocal ? false : { rejectUnauthorized: false },
        max: 3,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 10000
      });

      await dbPool.query(`
        CREATE TABLE IF NOT EXISTS powerwatch_kv (
          key TEXT PRIMARY KEY,
          value JSONB NOT NULL,
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);

      const res = await dbPool.query(`SELECT value FROM powerwatch_kv WHERE key = $1`, ['main_state']);
      if (res.rows.length > 0 && res.rows[0].value) {
        applyLoadedState(res.rows[0].value);
        console.log(`✅ [POSTGRES] Estado cargado desde base de datos (${state.historyLogs.length} eventos históricos).`);
      } else if (fs.existsSync(STATE_FILE)) {
        const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
        applyLoadedState(saved);
        await flushStateToPostgres();
        console.log('✅ [POSTGRES] Estado migrado desde state.json local hacia PostgreSQL.');
      } else {
        console.log('ℹ️ [POSTGRES] Base de datos conectada y lista (primer arranque en modo WAITING_ESP32).');
      }
      storageMode = 'postgresql';
    } catch (err) {
      console.error('❌ [POSTGRES] No se pudo conectar, usando state.json local:', err.message);
      dbPool = null;
      storageMode = 'local_file';
    }
  }

  // 2. Fallback a state.json local si no estamos usando Postgres
  if (storageMode === 'local_file') {
    try {
      if (fs.existsSync(STATE_FILE)) {
        const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
        applyLoadedState(saved);
        console.log(`✅ Estado previo cargado desde state.json (${state.historyLogs.length} eventos). Modo seguro WAITING_ESP32.`);
      } else {
        console.log('ℹ️ Primer arranque sin state.json. Servidor en modo seguro WAITING_ESP32.');
      }
    } catch (err) {
      console.warn('⚠️ Error al leer state.json:', err.message);
    }
  }

  setupWebPush();
  storageReady = true;
}

// =========================================================================
// MIDDLEWARE
// =========================================================================
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html') || filePath.endsWith('.js')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  }
}));

// =========================================================================
// NOTIFICACIONES: TELEGRAM (CON REINTENTOS Y COLA) + WEB PUSH NATIVO
// =========================================================================

function appendSponsorFooter(htmlContent) {
  if (!SPONSOR_TELEGRAM_FOOTER) return htmlContent;
  return `${htmlContent}\n\n${SPONSOR_TELEGRAM_FOOTER}`;
}

function updateHistoryTelegramStatus(eventId, telegramSent, telegramError = null) {
  if (!eventId) return;
  const entry = state.historyLogs.find(item => item.id === eventId);
  if (entry) {
    entry.telegramSent = telegramSent;
    if (telegramError) {
      entry.telegramError = telegramError;
    } else {
      delete entry.telegramError;
    }
    persistState(true);
  }
}

function getTelegramTargets() {
  const raw = [TELEGRAM_CHAT_ID, TELEGRAM_CHANNEL_ID]
    .filter(Boolean)
    .join(',')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return [...new Set(raw)];
}

async function sendTelegramToTarget(targetChatId, htmlContent, options = {}) {
  const {
    maxRetries = 5,
    baseDelayMs = 2000,
    timeoutMs = 15000
  } = options;

  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  let lastError = 'Error desconocido';

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: targetChatId,
          text: htmlContent,
          parse_mode: 'HTML',
          disable_web_page_preview: true
        }),
        signal: controller.signal
      });

      clearTimeout(timer);

      const rawText = await response.text();
      let data = null;
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }

      if (response.ok && data && data.ok) {
        console.log(`✅ [TELEGRAM -> ${targetChatId}] Enviado con éxito (intento ${attempt}/${maxRetries})`);
        return { success: true, attempts: attempt, target: targetChatId };
      }

      const apiDesc = (data && data.description) ? data.description : `HTTP ${response.status}: ${rawText.slice(0, 120)}`;
      lastError = apiDesc;

      if (response.status === 429) {
        const retryAfterSec = (data && data.parameters && data.parameters.retry_after) ? data.parameters.retry_after : 5;
        console.warn(`⏳ [TELEGRAM -> ${targetChatId}] Rate limit 429 (intento ${attempt}/${maxRetries}). Esperando ${retryAfterSec + 1}s...`);
        if (attempt < maxRetries) {
          await sleep((retryAfterSec + 1) * 1000);
          continue;
        }
        break;
      }

      if (response.status >= 400 && response.status < 500) {
        console.error(`❌ [TELEGRAM -> ${targetChatId}] Error permanente (${response.status}): ${apiDesc}`);
        return { success: false, retryable: false, attempts: attempt, error: `${targetChatId}: ${apiDesc}`, target: targetChatId };
      }

      console.warn(`⚠️ [TELEGRAM -> ${targetChatId}] Error temporal (intento ${attempt}/${maxRetries}): ${apiDesc}`);
    } catch (error) {
      clearTimeout(timer);
      lastError = error.name === 'AbortError'
        ? `Timeout tras ${Math.round(timeoutMs / 1000)}s conectando con api.telegram.org`
        : `${error.message}${error.cause && error.cause.code ? ` (${error.cause.code})` : ''}`;
      console.warn(`⚠️ [TELEGRAM -> ${targetChatId}] Error de red (intento ${attempt}/${maxRetries}): ${lastError}`);
    }

    if (attempt < maxRetries) {
      const delayMs = Math.min(30000, baseDelayMs * Math.pow(2, attempt - 1));
      await sleep(delayMs);
    }
  }

  console.error(`❌ [TELEGRAM -> ${targetChatId}] Falló tras ${maxRetries} intentos: ${lastError}`);
  return { success: false, retryable: true, attempts: maxRetries, error: `${targetChatId}: ${lastError}`, target: targetChatId };
}

async function sendTelegramMessage(htmlContent, options = {}) {
  const targets = getTelegramTargets();

  if (!TELEGRAM_BOT_TOKEN || targets.length === 0) {
    const errMsg = 'Credenciales de Telegram no configuradas';
    console.warn('⚠️ Telegram no configurado (TELEGRAM_BOT_TOKEN o TELEGRAM_CHAT_ID/TELEGRAM_CHANNEL_ID ausentes)');
    state.lastTelegramStatus = {
      success: false,
      timestamp: Date.now(),
      timestampFormatted: formatDateTime(Date.now()),
      attempts: 0,
      error: errMsg
    };
    persistState();
    return { success: false, retryable: false, attempts: 0, error: errMsg };
  }

  const results = await Promise.all(targets.map(t => sendTelegramToTarget(t, htmlContent, options)));
  const allOk = results.every(r => r.success);
  const anyOk = results.some(r => r.success);
  const anyRetryable = results.some(r => !r.success && r.retryable);
  const errors = results.filter(r => !r.success).map(r => r.error).join(' | ');
  const totalAttempts = Math.max(...results.map(r => r.attempts || 0));

  const now = Date.now();
  state.lastTelegramStatus = {
    success: allOk,
    timestamp: now,
    timestampFormatted: formatDateTime(now),
    attempts: totalAttempts,
    targetsCount: targets.length,
    error: errors || null
  };
  persistState();

  if (allOk) {
    return { success: true, attempts: totalAttempts, targetsCount: targets.length };
  }
  return {
    success: anyOk && !anyRetryable,
    partialSuccess: anyOk && !allOk,
    retryable: anyRetryable,
    attempts: totalAttempts,
    error: errors
  };
}

async function deliverTelegramAlert(htmlContent, historyEventId = null) {
  const finalContent = appendSponsorFooter(htmlContent);
  const result = await sendTelegramMessage(finalContent, { maxRetries: 5, baseDelayMs: 2000, timeoutMs: 15000 });

  if (result.success) {
    updateHistoryTelegramStatus(historyEventId, true);
    return result;
  }

  updateHistoryTelegramStatus(historyEventId, false, result.error);

  if (result.retryable) {
    state.pendingTelegramQueue.push({
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      htmlContent: finalContent,
      historyEventId,
      createdAt: Date.now(),
      retryCount: 0,
      nextRetryAt: Date.now() + 60000
    });
    if (state.pendingTelegramQueue.length > 20) {
      state.pendingTelegramQueue = state.pendingTelegramQueue.slice(-20);
    }
    persistState(true);
    console.warn(`🔁 [TELEGRAM QUEUE] Mensaje encolado para reintento en 60s (en cola: ${state.pendingTelegramQueue.length})`);
  }

  return result;
}

let isProcessingTelegramQueue = false;
async function processPendingTelegramQueue() {
  if (!storageReady || isProcessingTelegramQueue || state.pendingTelegramQueue.length === 0) return;
  isProcessingTelegramQueue = true;

  try {
    const now = Date.now();
    const MAX_QUEUE_AGE_MS = 12 * 60 * 60 * 1000;
    const MAX_QUEUE_RETRIES = 30;
    const remaining = [];

    for (const item of state.pendingTelegramQueue) {
      if (now - item.createdAt > MAX_QUEUE_AGE_MS || item.retryCount >= MAX_QUEUE_RETRIES) {
        updateHistoryTelegramStatus(item.historyEventId, false, 'Expiró tras múltiples reintentos');
        continue;
      }

      if (now < item.nextRetryAt) {
        remaining.push(item);
        continue;
      }

      console.log(`🔁 [TELEGRAM QUEUE] Reintentando mensaje (ciclo ${item.retryCount + 1}/${MAX_QUEUE_RETRIES})...`);
      const res = await sendTelegramMessage(item.htmlContent, { maxRetries: 2, baseDelayMs: 2000, timeoutMs: 15000 });

      if (res.success) {
        updateHistoryTelegramStatus(item.historyEventId, true);
      } else if (res.retryable) {
        item.retryCount += 1;
        item.nextRetryAt = Date.now() + Math.min(5 * 60 * 1000, 60000 * item.retryCount);
        updateHistoryTelegramStatus(item.historyEventId, false, res.error);
        remaining.push(item);
      } else {
        updateHistoryTelegramStatus(item.historyEventId, false, res.error);
      }
    }

    state.pendingTelegramQueue = remaining;
    persistState(true);
  } finally {
    isProcessingTelegramQueue = false;
  }
}

setInterval(processPendingTelegramQueue, 60000);

async function sendWebPushToAll(payload) {
  if (!pushEnabled || state.pushSubscriptions.length === 0) {
    return { sent: 0, failed: 0, removed: 0 };
  }

  const body = JSON.stringify({
    title: payload.title || PUBLIC_CONFIG.siteTitle,
    body: payload.body || '',
    tag: payload.tag || 'powerwatch-alert',
    url: payload.url || '/',
    status: payload.status || 'INFO',
    timestamp: Date.now()
  });

  const expiredEndpoints = new Set();
  let sent = 0;
  let failed = 0;

  const BATCH_SIZE = 20;
  for (let i = 0; i < state.pushSubscriptions.length; i += BATCH_SIZE) {
    const batch = state.pushSubscriptions.slice(i, i + BATCH_SIZE);
    await Promise.all(batch.map(async (sub) => {
      try {
        await webpush.sendNotification(sub, body, { TTL: 3600 });
        sent++;
      } catch (err) {
        failed++;
        if (err && (err.statusCode === 404 || err.statusCode === 410)) {
          expiredEndpoints.add(sub.endpoint);
        } else {
          console.warn(`⚠️ [WEB PUSH] Error enviando a suscriptor: ${err.message}`);
        }
      }
    }));
  }

  if (expiredEndpoints.size > 0) {
    state.pushSubscriptions = state.pushSubscriptions.filter(s => !expiredEndpoints.has(s.endpoint));
    persistState(true);
  }

  console.log(`🔔 [WEB PUSH] Enviados: ${sent}, fallidos: ${failed}, expirados removidos: ${expiredEndpoints.size}`);
  return { sent, failed, removed: expiredEndpoints.size };
}

// =========================================================================
// HISTORIAL Y ANALÍTICA HISTÓRICA (PATRONES, PROMEDIO Y GRÁFICO 7 DÍAS)
// =========================================================================

function addHistoryEvent(event) {
  const now = Date.now();
  const entry = {
    id: now.toString(36) + Math.random().toString(36).slice(2, 7),
    timestamp: now,
    timestampFormatted: formatDateTime(now),
    ...event
  };
  state.historyLogs.unshift(entry);

  if (state.historyLogs.length > MAX_HISTORY_LOGS) {
    state.historyLogs = state.historyLogs.slice(0, MAX_HISTORY_LOGS);
  }
  persistState(true);
  return entry;
}

function checkDayRollover() {
  const today = getVenezuelaDayString();
  if (state.currentDay !== today) {
    state.currentDay = today;
    state.pingsToday = 0;
    state.outagesToday = 0;
    state.totalDowntimeSecondsToday = 0;
    persistState(true);
  }
}

function computeAnalytics(now) {
  // 1. Cortes completados reales (excluir falsas alarmas de internet y valores atípicos)
  const completedOutages = state.historyLogs.filter(
    item => item.type === 'POWER_RESTORED' && !item.falseAlarmInternet && typeof item.durationSeconds === 'number' && item.durationSeconds >= 60 && item.durationSeconds <= 48 * 3600
  );

  // Promedio general de los últimos 20 cortes
  const recent20 = completedOutages.slice(0, 20);
  const avgOutageSeconds = recent20.length > 0
    ? Math.round(recent20.reduce((sum, item) => sum + item.durationSeconds, 0) / recent20.length)
    : null;

  // Para la estimación de retorno en apagones reales, priorizar cortes >= 30 min (racionamientos típicos)
  const longOutages = recent20.filter(item => item.durationSeconds >= 1800);
  const estimationBase = longOutages.length >= 2 ? longOutages : recent20;
  const estimationAvgSeconds = estimationBase.length >= 2
    ? Math.round(estimationBase.reduce((sum, item) => sum + item.durationSeconds, 0) / estimationBase.length)
    : null;

  let estimatedRestoreTime = null;
  let estimatedRestoreFormatted = null;
  let estimatedRemainingSeconds = null;
  let estimatedOverdue = false;

  if (state.status === 'DOWN' && estimationAvgSeconds) {
    const start = state.outageStartTime || state.stateStartTime || serverBootTime;
    estimatedRestoreTime = start + (estimationAvgSeconds * 1000);
    estimatedRestoreFormatted = formatTimeShort(estimatedRestoreTime);
    const diffSec = Math.floor((estimatedRestoreTime - now) / 1000);
    if (diffSec > 0) {
      estimatedRemainingSeconds = diffSec;
    } else {
      estimatedRemainingSeconds = 0;
      estimatedOverdue = true;
    }
  }

  // 2. Franja horaria más frecuente de cortes (en hora Venezuela)
  const buckets = [
    { key: 'madrugada', label: 'Madrugada (12am - 6am)', count: 0 },
    { key: 'manana', label: 'Mañana (6am - 12pm)', count: 0 },
    { key: 'tarde', label: 'Tarde (12pm - 6pm)', count: 0 },
    { key: 'noche', label: 'Noche (6pm - 12am)', count: 0 }
  ];

  const realStarts = state.historyLogs.filter(item => item.type === 'OUTAGE_START' && !item.falseAlarmInternet);
  for (const ev of realStarts) {
    const h = getVenezuelaHour(ev.timestamp);
    if (h < 6) buckets[0].count++;
    else if (h < 12) buckets[1].count++;
    else if (h < 18) buckets[2].count++;
    else buckets[3].count++;
  }

  const totalStarts = realStarts.length;
  let peakOutageWindow = null;
  if (totalStarts > 0) {
    const top = [...buckets].sort((a, b) => b.count - a.count)[0];
    peakOutageWindow = {
      label: top.label,
      count: top.count,
      percentage: Math.round((top.count / totalStarts) * 100)
    };
  }

  // 3. Gráfico diario de los últimos 7 días (recortando intervalos exactos por día en UTC-4)
  const intervals = [];
  for (const item of completedOutages) {
    const endTs = item.restoredTime || item.timestamp;
    const startTs = item.outageStartTime || (endTs - item.durationSeconds * 1000);
    if (endTs > startTs) {
      intervals.push({ start: startTs, end: endTs });
    }
  }
  if (state.status === 'DOWN') {
    const activeStart = state.outageStartTime || state.stateStartTime || serverBootTime;
    if (now > activeStart) {
      intervals.push({ start: activeStart, end: now });
    }
  }

  const DAY_NAMES = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
  const MONTH_NAMES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  const todayStr = getVenezuelaDayString(now);
  const todayStartMs = getStartOfDayVenezuela(todayStr);

  function buildDayBuckets(numDays) {
    const bucketsArr = [];
    for (let offset = numDays - 1; offset >= 0; offset--) {
      const dayStart = todayStartMs - (offset * 24 * 60 * 60 * 1000);
      const dayEnd = offset === 0 ? now : (dayStart + 24 * 60 * 60 * 1000);
      const totalDaySeconds = Math.max(1, Math.floor((dayEnd - dayStart) / 1000));

      let downtimeSec = 0;
      let outagesCount = 0;
      for (const iv of intervals) {
        const overlapStart = Math.max(dayStart, iv.start);
        const overlapEnd = Math.min(dayEnd, iv.end);
        if (overlapEnd > overlapStart) {
          downtimeSec += Math.floor((overlapEnd - overlapStart) / 1000);
        }
        if (iv.start >= dayStart && iv.start < dayEnd) {
          outagesCount++;
        }
      }

      downtimeSec = Math.min(totalDaySeconds, downtimeSec);
      const veDate = new Date(dayStart + VE_OFFSET_MS);
      const dayNum = String(veDate.getUTCDate()).padStart(2, '0');
      const weekdayShort = DAY_NAMES[veDate.getUTCDay()];
      const monthShort = MONTH_NAMES[veDate.getUTCMonth()];
      const dayLabel = offset === 0 ? 'Hoy' : `${weekdayShort} ${dayNum}`;
      const uptimePct = Math.max(0, Math.min(100, ((totalDaySeconds - downtimeSec) / totalDaySeconds) * 100));

      let severity = 'none';
      if (downtimeSec >= 5 * 3600) severity = 'severe';
      else if (downtimeSec >= 3 * 3600) severity = 'high';
      else if (downtimeSec >= 3600) severity = 'medium';
      else if (downtimeSec > 0) severity = 'low';

      bucketsArr.push({
        date: getVenezuelaDayString(dayStart),
        dayNum,
        weekdayShort,
        monthShort,
        label: dayLabel,
        fullLabel: `${weekdayShort} ${dayNum} ${monthShort}`,
        outagesCount,
        downtimeSeconds: downtimeSec,
        downtimeHours: Number((downtimeSec / 3600).toFixed(1)),
        downtimeFormatted: downtimeSec > 0 ? formatDurationShort(downtimeSec) : '0m',
        uptimePercentage: Number(uptimePct.toFixed(1)),
        severity
      });
    }
    return bucketsArr;
  }

  const monthlyStats = buildDayBuckets(30);
  const dailyStats = monthlyStats.slice(-7);
  const prevWeekStats = monthlyStats.slice(-14, -7);

  const totalDowntime7dSeconds = dailyStats.reduce((sum, d) => sum + d.downtimeSeconds, 0);
  const totalOutages7d = dailyStats.reduce((sum, d) => sum + d.outagesCount, 0);
  const prevWeekDowntimeSeconds = prevWeekStats.reduce((sum, d) => sum + d.downtimeSeconds, 0);
  const weeklyDeltaPercent = prevWeekDowntimeSeconds > 0
    ? Math.round(((totalDowntime7dSeconds - prevWeekDowntimeSeconds) / prevWeekDowntimeSeconds) * 100)
    : null;

  const worstDay7d = [...dailyStats].sort((a, b) => b.downtimeSeconds - a.downtimeSeconds)[0] || null;
  const totalDowntime30dSeconds = monthlyStats.reduce((sum, d) => sum + d.downtimeSeconds, 0);
  const cleanDays30d = monthlyStats.filter(d => d.downtimeSeconds === 0).length;
  const worstDay30d = [...monthlyStats].sort((a, b) => b.downtimeSeconds - a.downtimeSeconds)[0] || null;

  return {
    totalRecordedOutages: completedOutages.length,
    avgOutageSeconds,
    avgOutageFormatted: avgOutageSeconds ? formatDurationShort(avgOutageSeconds) : 'Sin datos aún',
    estimationSampleSize: estimationBase.length,
    estimatedRestoreTime,
    estimatedRestoreFormatted,
    estimatedRemainingSeconds,
    estimatedRemainingFormatted: estimatedRemainingSeconds ? formatDurationShort(estimatedRemainingSeconds) : null,
    estimatedOverdue,
    peakOutageWindow,
    totalDowntime7dSeconds,
    totalDowntime7dFormatted: formatDurationShort(totalDowntime7dSeconds),
    totalDowntime30dSeconds,
    totalDowntime30dFormatted: formatDurationShort(totalDowntime30dSeconds),
    cleanDays30d,
    worstDay30d: worstDay30d && worstDay30d.downtimeSeconds > 0 ? worstDay30d : null,
    weeklySummary: {
      outagesThisWeek: totalOutages7d,
      downtimeThisWeekSeconds: totalDowntime7dSeconds,
      downtimeThisWeekFormatted: formatDurationShort(totalDowntime7dSeconds),
      downtimePrevWeekSeconds: prevWeekDowntimeSeconds,
      downtimePrevWeekFormatted: formatDurationShort(prevWeekDowntimeSeconds),
      deltaPercent: weeklyDeltaPercent,
      worstDay: worstDay7d && worstDay7d.downtimeSeconds > 0 ? worstDay7d : null
    },
    dailyStats,
    monthlyStats
  };
}

function buildWeeklyReportMessage(analytics, now = Date.now()) {
  const ws = analytics.weeklySummary || {};
  let trendLine = 'Sin semana previa para comparar';
  if (ws.deltaPercent !== null && ws.deltaPercent !== undefined) {
    if (ws.deltaPercent > 0) trendLine = `📈 +${ws.deltaPercent}% más horas sin luz que la semana anterior`;
    else if (ws.deltaPercent < 0) trendLine = `📉 ${Math.abs(ws.deltaPercent)}% menos horas sin luz que la semana anterior`;
    else trendLine = '➖ Igual a la semana anterior';
  }

  const worstLine = ws.worstDay
    ? `${ws.worstDay.fullLabel} (${ws.worstDay.downtimeFormatted})`
    : 'Ninguno (semana 100% estable)';

  const peakLine = analytics.peakOutageWindow
    ? `${analytics.peakOutageWindow.label} (${analytics.peakOutageWindow.percentage}%)`
    : 'Sin datos suficientes';

  return `📊 <b>RESUMEN SEMANAL — ${PUBLIC_CONFIG.sectorName.toUpperCase()}</b> 📊
━━━━━━━━━━━━━━━━━━━━━━━━
⚡ <b>Cortes últimos 7 días:</b> ${ws.outagesThisWeek || 0}
⏱️ <b>Total sin luz (7d):</b> ${ws.downtimeThisWeekFormatted || '0m'}
📉 <b>Tendencia:</b> ${trendLine}
📅 <b>Día más afectado:</b> ${worstLine}
🕒 <b>Franja más común:</b> ${peakLine}
📆 <b>Últimos 30 días:</b> ${analytics.cleanDays30d || 0} días sin cortes (${analytics.totalDowntime30dFormatted || '0m'} sin luz)
━━━━━━━━━━━━━━━━━━━━━━━━
📅 <i>Reporte generado el ${formatDateTime(now)}</i>`;
}

// Programador de Resumen Semanal automático (Domingos a las 8:00 p. m. hora Venezuela)
setInterval(async () => {
  if (!storageReady) return;
  const now = Date.now();
  const veDate = new Date(now + VE_OFFSET_MS);
  const dayOfWeek = veDate.getUTCDay(); // 0 = Domingo
  const hourVe = veDate.getUTCHours();
  const todayStr = getVenezuelaDayString(now);

  if (dayOfWeek === 0 && hourVe >= 20 && state.lastWeeklyReportDate !== todayStr) {
    state.lastWeeklyReportDate = todayStr;
    persistState(true);
    const analytics = computeAnalytics(now);
    const reportMsg = buildWeeklyReportMessage(analytics, now);
    console.log(`📊 [RESUMEN SEMANAL] Enviando reporte automático del domingo (${todayStr})...`);
    deliverTelegramAlert(reportMsg).catch(console.error);
  }
}, 60000);

// =========================================================================
// WATCHDOG INTERNO: Evaluación cada 5 segundos
// =========================================================================
setInterval(async () => {
  if (!storageReady) return;
  checkDayRollover();
  const now = Date.now();

  // CASO 1: EL SERVIDOR INICIÓ EN 'WAITING_ESP32' (Anti-Falsos Positivos)
  if (state.status === 'WAITING_ESP32') {
    const bootElapsedSeconds = Math.floor((now - serverBootTime) / 1000);

    if (bootElapsedSeconds >= BOOT_GRACE_PERIOD_SECONDS) {
      console.log('🚨 [BOOT WATCHDOG] 90s transcurridos sin respuesta del ESP32. Confirmando CORTE ELÉCTRICO.');

      const wasAlreadyDown = state.wasDownBeforeRestart && state.outageStartTime;
      state.status = 'DOWN';
      state.stateStartTime = now;

      if (!wasAlreadyDown) {
        state.outageStartTime = serverBootTime - (BOOT_GRACE_PERIOD_SECONDS * 1000);
        state.outagesToday++;
      }
      if (!state.lastPingTime) {
        state.lastPingTime = state.outageStartTime;
      }

      const outageEvent = addHistoryEvent({
        type: 'OUTAGE_START',
        message: wasAlreadyDown
          ? 'Corte de CORPOELEC activo confirmado tras reinicio del servidor'
          : 'Corte de CORPOELEC detectado (servidor arrancó sin señal del ESP32)',
        elapsedSeconds: bootElapsedSeconds
      });

      persistState(true);

      if (!wasAlreadyDown) {
        const analytics = computeAnalytics(now);
        const estLine = analytics.estimatedRestoreFormatted
          ? `\n🔮 <b>Retorno estimado:</b> ~${analytics.estimatedRestoreFormatted} (prom. ${analytics.avgOutageFormatted})`
          : '';

        const alertMessage =
`🚨 <b>CORTE ELÉCTRICO DETECTADO — ${PUBLIC_CONFIG.sectorName.toUpperCase()}</b> 🚨
━━━━━━━━━━━━━━━━━━━━━━━━
⚠️ <b>Estado:</b> SIN SUMINISTRO ELÉCTRICO
⏱️ <b>Verificación:</b> 90 seg tras arranque
📅 <b>Fecha y Hora:</b> ${formatDateTime(now)}
⚡ <b>Alimentación:</b> Red CORPOELEC sin energía${estLine}
━━━━━━━━━━━━━━━━━━━━━━━━
<i>El servidor confirmó que el ESP32 está apagado.</i>`;

        deliverTelegramAlert(alertMessage, outageEvent.id).catch(console.error);
        sendWebPushToAll({
          title: `🚨 Corte Eléctrico — ${PUBLIC_CONFIG.sectorName}`,
          body: `Sin suministro desde las ${formatTimeShort(now)}.${analytics.estimatedRestoreFormatted ? ` Retorno estimado: ~${analytics.estimatedRestoreFormatted}.` : ''}`,
          tag: 'powerwatch-outage',
          status: 'DOWN'
        }).catch(console.error);
      }
    }
    return;
  }

  // CASO 2: EL SERVIDOR ESTÁ EN ESTADO 'UP' NORMAL
  if (state.status === 'UP' && state.lastPingTime) {
    const elapsedSeconds = Math.floor((now - state.lastPingTime) / 1000);

    if (elapsedSeconds > GRACE_PERIOD_SECONDS) {
      state.status = 'DOWN';
      state.stateStartTime = now;
      state.outageStartTime = now;
      state.outagesToday++;

      console.log(`🚨 [WATCHDOG] CORTE DETECTADO: ${elapsedSeconds}s sin pings del ESP32.`);

      const outageEvent = addHistoryEvent({
        type: 'OUTAGE_START',
        message: 'Corte de CORPOELEC detectado (ESP32 sin energía eléctrica)',
        elapsedSeconds
      });

      const analytics = computeAnalytics(now);
      const estLine = analytics.estimatedRestoreFormatted
        ? `\n🔮 <b>Retorno estimado:</b> ~${analytics.estimatedRestoreFormatted} (prom. ${analytics.avgOutageFormatted})`
        : '';

      const alertMessage =
`🚨 <b>CORTE ELÉCTRICO DETECTADO — ${PUBLIC_CONFIG.sectorName.toUpperCase()}</b> 🚨
━━━━━━━━━━━━━━━━━━━━━━━━
⚠️ <b>Estado:</b> SIN SUMINISTRO ELÉCTRICO
⏱️ <b>Tiempo sin señal:</b> ${elapsedSeconds} seg (límite: ${GRACE_PERIOD_SECONDS}s)
📅 <b>Fecha y Hora:</b> ${formatDateTime(now)}
⚡ <b>Alimentación:</b> Red CORPOELEC sin energía${estLine}
━━━━━━━━━━━━━━━━━━━━━━━━
<i>El ESP32 no está recibiendo corriente por parte de CORPOELEC.</i>`;

      persistState(true);
      deliverTelegramAlert(alertMessage, outageEvent.id).catch(console.error);
      sendWebPushToAll({
        title: `🚨 Corte Eléctrico — ${PUBLIC_CONFIG.sectorName}`,
        body: `Sin suministro eléctrico (${formatTimeShort(now)}).${analytics.estimatedRestoreFormatted ? ` Retorno aprox: ~${analytics.estimatedRestoreFormatted}.` : ''}`,
        tag: 'powerwatch-outage',
        status: 'DOWN'
      }).catch(console.error);
    }
  }
}, 5000);

// =========================================================================
// ENDPOINTS DE LA API
// =========================================================================

/**
 * GET /api/health
 * Endpoint ligero para Keep-Alive externo (Cron-job.org / UptimeRobot)
 * NUNCA actualiza lastPingTime ni modifica el estado del ESP32.
 */
app.get('/api/health', (req, res) => {
  res.status(200).json({
    alive: true,
    version: '3.1.0',
    storageMode,
    serverTime: Date.now(),
    serverTimeFormatted: formatDateTime(Date.now()),
    systemStatus: state.status,
    uptimeSeconds: Math.floor((Date.now() - serverBootTime) / 1000)
  });
});

/**
 * GET /api/ping
 * Invocado por el ESP32 cada 60s.
 * Parámetros opcionales v3.0: uptime (seg), resetReason, rssi (dBm), voltage (V)
 */
app.get('/api/ping', async (req, res) => {
  const clientKey = req.query.key;

  if (!clientKey || clientKey !== PING_SECRET_KEY) {
    return res.status(401).json({ status: 'error', message: 'Clave no válida o no proporcionada' });
  }

  checkDayRollover();
  const now = Date.now();
  const previousStatus = state.status;
  const previousPing = state.lastPingTime;
  const previousUptime = state.deviceTelemetry ? state.deviceTelemetry.uptimeSeconds : null;

  // Leer telemetría opcional enviada por firmware v3.0
  const parsedUptime = req.query.uptime !== undefined ? parseInt(req.query.uptime, 10) : null;
  const parsedRssi = req.query.rssi !== undefined ? parseInt(req.query.rssi, 10) : null;
  const parsedVoltage = req.query.voltage !== undefined ? parseFloat(req.query.voltage) : null;
  const resetReason = req.query.resetReason ? String(req.query.resetReason).slice(0, 40) : null;

  if (parsedUptime !== null || parsedRssi !== null || parsedVoltage !== null || resetReason !== null) {
    state.deviceTelemetry = {
      uptimeSeconds: Number.isFinite(parsedUptime) ? parsedUptime : (state.deviceTelemetry?.uptimeSeconds ?? null),
      rssi: Number.isFinite(parsedRssi) ? parsedRssi : (state.deviceTelemetry?.rssi ?? null),
      voltage: Number.isFinite(parsedVoltage) ? parsedVoltage : (state.deviceTelemetry?.voltage ?? null),
      resetReason: resetReason || (state.deviceTelemetry?.resetReason ?? null),
      updatedAt: now
    };
  }

  // CASO A: El servidor arrancó y estaba en WAITING_ESP32
  if (previousStatus === 'WAITING_ESP32') {
    const wasDownBefore = state.wasDownBeforeRestart && state.outageStartTime;

    if (wasDownBefore) {
      const outageStart = state.outageStartTime;
      const durationSeconds = Math.max(0, Math.floor((now - outageStart) / 1000));
      const durationFormatted = formatDuration(durationSeconds);
      state.totalDowntimeSecondsToday += durationSeconds;

      state.status = 'UP';
      state.stateStartTime = now;
      state.lastPingTime = now;
      state.outageStartTime = null;
      state.wasDownBeforeRestart = false;
      state.pingsToday++;

      console.log(`⚡ [RESTABLECIDO TRAS REINICIO] Energía recuperada tras ${durationFormatted}.`);
      const restoredEvent = addHistoryEvent({
        type: 'POWER_RESTORED',
        message: `Energía de CORPOELEC restablecida tras ${durationFormatted}`,
        outageStartTime: outageStart,
        restoredTime: now,
        durationSeconds,
        durationFormatted
      });

      const restoredMessage =
`⚡ <b>¡ENERGÍA ELÉCTRICA RESTABLECIDA — ${PUBLIC_CONFIG.sectorName.toUpperCase()}!</b> ⚡
━━━━━━━━━━━━━━━━━━━━━━━━
✅ <b>Estado:</b> SERVICIO DE CORPOELEC ACTIVO
⏳ <b>Duración del apagón:</b> ${durationFormatted}
📅 <b>Hora de retorno:</b> ${formatDateTime(now)}
📊 <b>Cortes registrados hoy:</b> ${state.outagesToday}
━━━━━━━━━━━━━━━━━━━━━━━━
<i>El suministro de CORPOELEC ha retornado y el ESP32 reanudó su transmisión.</i>`;

      deliverTelegramAlert(restoredMessage, restoredEvent.id).catch(console.error);
      sendWebPushToAll({
        title: `⚡ ¡Volvió la luz! — ${PUBLIC_CONFIG.sectorName}`,
        body: `Energía restablecida a las ${formatTimeShort(now)} tras ${durationFormatted} sin servicio.`,
        tag: 'powerwatch-restored',
        status: 'UP'
      }).catch(console.error);
      persistState(true);

      return res.status(200).json({
        status: 'ok',
        systemStatus: state.status,
        timestamp: now,
        elapsedSinceLast: 0
      });
    }

    state.status = 'UP';
    state.stateStartTime = now;
    state.lastPingTime = now;
    state.outageStartTime = null;
    state.wasDownBeforeRestart = false;
    state.pingsToday++;

    console.log('⚡ [SINCRONIZADO] Primer latido del ESP32 recibido. Estado pasa a UP silenciosamente.');
    addHistoryEvent({
      type: 'SYSTEM_START',
      message: 'Servidor sincronizado con el ESP32 tras arranque'
    });
    persistState(true);

    return res.status(200).json({
      status: 'ok',
      systemStatus: state.status,
      timestamp: now,
      elapsedSinceLast: 0
    });
  }

  // CASO B: Veníamos de un corte (DOWN -> UP)
  if (previousStatus === 'DOWN') {
    const outageStart = state.outageStartTime || (previousPing ? previousPing + (GRACE_PERIOD_SECONDS * 1000) : (now - (GRACE_PERIOD_SECONDS * 1000)));
    const durationSeconds = Math.max(0, Math.floor((now - outageStart) / 1000));
    const durationFormatted = formatDuration(durationSeconds);

    // Detección inteligente: ¿el ESP32 siguió encendido sin reiniciarse (caída de internet)?
    const hasValidUptime = Number.isFinite(parsedUptime) && parsedUptime > 0;
    const espNeverRebooted = hasValidUptime && (
      parsedUptime > (durationSeconds + 30) ||
      (previousUptime !== null && parsedUptime > previousUptime)
    );

    if (espNeverRebooted) {
      console.log(`📶 [INTERNET RESTABLECIDO] ESP32 nunca se apagó (uptime ${parsedUptime}s > corte ${durationSeconds}s). Corrigiendo falsa alarma.`);

      // Corregir el falso apagón en estadísticas y en el historial reciente
      if (state.outagesToday > 0 && getVenezuelaDayString(outageStart) === state.currentDay) {
        state.outagesToday = Math.max(0, state.outagesToday - 1);
      }
      const recentStart = state.historyLogs.find(e => e.type === 'OUTAGE_START' && !e.falseAlarmInternet);
      if (recentStart && Math.abs(recentStart.timestamp - outageStart) < 10 * 60 * 1000) {
        recentStart.falseAlarmInternet = true;
        recentStart.message = `${recentStart.message} [Corregido: fue caída de internet]`;
      }

      state.status = 'UP';
      state.stateStartTime = previousPing || (now - (parsedUptime * 1000));
      state.outageStartTime = null;
      state.wasDownBeforeRestart = false;

      const internetEvent = addHistoryEvent({
        type: 'INTERNET_RESTORED',
        message: `Falsa alarma corregida: fue una caída de internet (${durationFormatted}), la luz nunca se fue`,
        durationSeconds,
        durationFormatted
      });

      const internetMessage =
`📶 <b>AVISO: FALSA ALARMA CORREGIDA — ${PUBLIC_CONFIG.sectorName.toUpperCase()}</b>
━━━━━━━━━━━━━━━━━━━━━━━━
✅ <b>Servicio Eléctrico:</b> SIEMPRE ACTIVO (sin corte)
🌐 <b>Causa real:</b> Caída temporal de internet (${durationFormatted})
📅 <b>Hora:</b> ${formatDateTime(now)}
━━━━━━━━━━━━━━━━━━━━━━━━
<i>El ESP32 confirmó que nunca perdió energía eléctrica (tiempo encendido: ${formatDuration(parsedUptime)}).</i>`;

      deliverTelegramAlert(internetMessage, internetEvent.id).catch(console.error);
      sendWebPushToAll({
        title: `📶 Aviso — ${PUBLIC_CONFIG.sectorName}`,
        body: `Falsa alarma corregida: fue una caída de internet (${durationFormatted}), la luz nunca se fue.`,
        tag: 'powerwatch-restored',
        status: 'UP'
      }).catch(console.error);
    } else {
      // Corte eléctrico real confirmado (el ESP32 se apagó y reinició)
      state.status = 'UP';
      state.stateStartTime = now;
      state.totalDowntimeSecondsToday += durationSeconds;

      console.log(`⚡ [RESTABLECIDO] Energía de CORPOELEC recuperada tras ${durationFormatted}.`);

      const restoredEvent = addHistoryEvent({
        type: 'POWER_RESTORED',
        message: `Energía de CORPOELEC restablecida tras ${durationFormatted}`,
        outageStartTime: outageStart,
        restoredTime: now,
        durationSeconds,
        durationFormatted
      });

      state.outageStartTime = null;
      state.wasDownBeforeRestart = false;

      const restoredMessage =
`⚡ <b>¡ENERGÍA ELÉCTRICA RESTABLECIDA — ${PUBLIC_CONFIG.sectorName.toUpperCase()}!</b> ⚡
━━━━━━━━━━━━━━━━━━━━━━━━
✅ <b>Estado:</b> SERVICIO DE CORPOELEC ACTIVO
⏳ <b>Duración del apagón:</b> ${durationFormatted}
📅 <b>Hora de retorno:</b> ${formatDateTime(now)}
📊 <b>Cortes registrados hoy:</b> ${state.outagesToday}
━━━━━━━━━━━━━━━━━━━━━━━━
<i>El suministro de CORPOELEC ha retornado y el ESP32 reanudó su transmisión.</i>`;

      deliverTelegramAlert(restoredMessage, restoredEvent.id).catch(console.error);
      sendWebPushToAll({
        title: `⚡ ¡Volvió la luz! — ${PUBLIC_CONFIG.sectorName}`,
        body: `Servicio restablecido a las ${formatTimeShort(now)} tras ${durationFormatted} sin luz.`,
        tag: 'powerwatch-restored',
        status: 'UP'
      }).catch(console.error);
    }
  }

  // Actualizar métricas generales (ping rutinario: solo memoria y disco local para no despertar a Neon cada 30-60s)
  state.status = 'UP';
  state.lastPingTime = now;
  state.pingsToday++;
  persistState(false);

  return res.status(200).json({
    status: 'ok',
    systemStatus: state.status,
    timestamp: now,
    elapsedSinceLast: previousPing ? Math.floor((now - previousPing) / 1000) : 0
  });
});

/**
 * GET /api/status
 * Estado completo del sistema, analítica histórica y configuración pública
 */
app.get('/api/status', (req, res) => {
  checkDayRollover();
  const now = Date.now();
  const bootElapsedSeconds = Math.floor((now - serverBootTime) / 1000);
  const remainingBootSeconds = Math.max(0, BOOT_GRACE_PERIOD_SECONDS - bootElapsedSeconds);

  const effectiveLastPingTime = state.lastPingTime || state.outageStartTime;
  const elapsedSeconds = effectiveLastPingTime ? Math.floor((now - effectiveLastPingTime) / 1000) : null;

  let currentOutageDuration = 0;
  if (state.status === 'DOWN') {
    const start = state.outageStartTime || state.stateStartTime || serverBootTime;
    currentOutageDuration = Math.max(0, Math.floor((now - start) / 1000));
  }

  const totalDowntimeSeconds = state.totalDowntimeSecondsToday + currentOutageDuration;
  const totalDowntimeToday = formatDuration(totalDowntimeSeconds);

  const startOfDay = getStartOfDayVenezuela();
  const secondsElapsedToday = Math.max(1, Math.floor((now - startOfDay) / 1000));
  const uptimeRatio = Math.max(0, Math.min(100, ((secondsElapsedToday - totalDowntimeSeconds) / secondsElapsedToday) * 100));
  const uptimePercentage = `${uptimeRatio.toFixed(1)}%`;

  let currentStateDuration = '';
  let currentStateDurationSeconds = 0;

  if (state.status === 'UP') {
    currentStateDurationSeconds = Math.max(0, Math.floor((now - (state.stateStartTime || now)) / 1000));
    currentStateDuration = `Con luz desde hace ${formatDuration(currentStateDurationSeconds)}`;
  } else if (state.status === 'DOWN') {
    currentStateDurationSeconds = currentOutageDuration;
    currentStateDuration = `Sin luz desde hace ${formatDuration(currentStateDurationSeconds)}`;
  } else {
    currentStateDurationSeconds = bootElapsedSeconds;
    currentStateDuration = `Verificando señal desde hace ${formatDuration(currentStateDurationSeconds)} (faltan ${remainingBootSeconds}s)`;
  }

  const analytics = computeAnalytics(now);

  res.json({
    version: '3.1.0',
    status: state.status,
    storageMode,
    config: PUBLIC_CONFIG,
    serverBootTime,
    bootElapsedSeconds,
    bootGracePeriodSeconds: BOOT_GRACE_PERIOD_SECONDS,
    remainingBootSeconds,
    lastPingTime: effectiveLastPingTime,
    lastPingFormatted: formatDateTime(effectiveLastPingTime),
    elapsedSeconds,
    gracePeriodSeconds: GRACE_PERIOD_SECONDS,
    pingsToday: state.pingsToday,
    outagesToday: state.outagesToday,
    outageStartTime: state.outageStartTime,
    outageStartTimeFormatted: formatDateTime(state.outageStartTime),
    totalDowntimeToday,
    totalDowntimeSeconds,
    uptimePercentage,
    currentStateDuration,
    currentStateDurationSeconds,
    stateStartTime: state.stateStartTime,
    currentOutageDuration,
    currentOutageDurationFormatted: formatDuration(currentOutageDuration),
    serverTime: now,
    serverTimeFormatted: formatDateTime(now),
    lastTelegramStatus: state.lastTelegramStatus,
    pendingTelegramCount: state.pendingTelegramQueue.length,
    pushEnabled,
    pushSubscriberCount: state.pushSubscriptions.length,
    deviceTelemetry: state.deviceTelemetry,
    analytics,
    historyLogs: state.historyLogs.slice(0, 60)
  });
});

// =========================================================================
// ENDPOINTS WEB PUSH (NOTIFICACIONES NATIVAS AL NAVEGADOR / PWA)
// =========================================================================

app.get('/api/push/public-key', (req, res) => {
  res.json({
    enabled: pushEnabled,
    publicKey: activeVapidPublicKey,
    subscriberCount: state.pushSubscriptions.length
  });
});

app.post('/api/push/subscribe', (req, res) => {
  if (!pushEnabled) {
    return res.status(503).json({ success: false, error: 'Web Push no disponible en el servidor' });
  }
  const subscription = req.body;
  if (!subscription || !subscription.endpoint || !subscription.keys) {
    return res.status(400).json({ success: false, error: 'Suscripción Push inválida' });
  }

  const exists = state.pushSubscriptions.some(s => s.endpoint === subscription.endpoint);
  if (!exists) {
    state.pushSubscriptions.push({
      endpoint: subscription.endpoint,
      expirationTime: subscription.expirationTime || null,
      keys: {
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth
      },
      subscribedAt: Date.now()
    });
    if (state.pushSubscriptions.length > 2000) {
      state.pushSubscriptions = state.pushSubscriptions.slice(-2000);
    }
    persistState(true);
  }

  return res.json({
    success: true,
    message: 'Notificaciones activadas en este dispositivo',
    subscriberCount: state.pushSubscriptions.length
  });
});

app.post('/api/push/unsubscribe', (req, res) => {
  const { endpoint } = req.body || {};
  if (!endpoint) {
    return res.status(400).json({ success: false, error: 'Endpoint requerido' });
  }
  const before = state.pushSubscriptions.length;
  state.pushSubscriptions = state.pushSubscriptions.filter(s => s.endpoint !== endpoint);
  if (state.pushSubscriptions.length !== before) {
    persistState(true);
  }
  return res.json({ success: true, subscriberCount: state.pushSubscriptions.length });
});

// =========================================================================
// EXPORTACIÓN PÚBLICA DE HISTORIAL (JSON / CSV)
// =========================================================================

app.get('/api/export-history', (req, res) => {
  const format = (req.query.format || 'json').toLowerCase();
  if (format === 'csv') {
    const header = 'fecha_hora_venezuela,tipo,mensaje,duracion_segundos,duracion_legible\n';
    const rows = state.historyLogs.map(item => {
      const cols = [
        item.timestampFormatted || formatDateTime(item.timestamp),
        item.type || '',
        (item.message || '').replace(/"/g, '""'),
        item.durationSeconds ?? '',
        item.durationFormatted || ''
      ];
      return cols.map(v => `"${v}"`).join(',');
    }).join('\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="historial-electricidad-${getVenezuelaDayString()}.csv"`);
    return res.send('\uFEFF' + header + rows);
  }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="historial-electricidad-${getVenezuelaDayString()}.json"`);
  return res.send(JSON.stringify({
    exportedAt: formatDateTime(Date.now()),
    sector: PUBLIC_CONFIG.sectorName,
    totalEvents: state.historyLogs.length,
    historyLogs: state.historyLogs
  }, null, 2));
});

// =========================================================================
// ENDPOINTS DE ADMINISTRACIÓN (PROTEGIDOS CON PING_SECRET_KEY)
// =========================================================================

app.post('/api/admin/verify', (req, res) => {
  const { key } = req.body || {};
  if (!key || key !== PING_SECRET_KEY) {
    return res.status(401).json({ success: false, error: 'Clave secreta incorrecta' });
  }
  return res.json({
    success: true,
    storageMode,
    pushSubscriberCount: state.pushSubscriptions.length,
    pendingTelegramCount: state.pendingTelegramQueue.length,
    totalHistoryEvents: state.historyLogs.length
  });
});

app.post('/api/adjust-outage-time', async (req, res) => {
  const { key, time, date } = req.body || {};

  if (!key || key !== PING_SECRET_KEY) {
    return res.status(401).json({ success: false, error: 'Clave no autorizada o incorrecta' });
  }

  if (!time) {
    return res.status(400).json({ success: false, error: 'Debes proporcionar la hora (ej: 06:57 AM o 14:30)' });
  }

  const parsedTimestamp = parseTimeToTimestamp(time, date);
  if (!parsedTimestamp) {
    return res.status(400).json({ success: false, error: 'Formato de hora no válido. Ejemplos válidos: "06:57 AM", "6:57", "18:30"' });
  }

  if (parsedTimestamp > Date.now()) {
    return res.status(400).json({ success: false, error: 'La hora del corte no puede ser en el futuro.' });
  }

  state.status = 'DOWN';
  state.outageStartTime = parsedTimestamp;
  state.stateStartTime = parsedTimestamp;
  state.lastPingTime = parsedTimestamp;
  state.wasDownBeforeRestart = true;

  const formattedTime = formatDateTime(parsedTimestamp);
  console.log(`✏️ [AJUSTE MANUAL] Hora de inicio de apagón ajustada a: ${formattedTime}`);

  addHistoryEvent({
    type: 'OUTAGE_START',
    message: `Hora de corte ajustada manualmente a las ${formattedTime}`,
    manualAdjustment: true
  });

  persistState(true);

  return res.json({
    success: true,
    message: `Hora de inicio de apagón ajustada exitosamente a las ${formattedTime}`,
    outageStartTime: parsedTimestamp,
    outageStartTimeFormatted: formattedTime
  });
});

app.post('/api/test-telegram', async (req, res) => {
  const { key } = req.body || {};

  if (!key || key !== PING_SECRET_KEY) {
    return res.status(401).json({ success: false, error: 'Clave no autorizada o incorrecta' });
  }

  const now = Date.now();
  const testMessage =
`🔔 <b>MENSAJE DE PRUEBA — ${PUBLIC_CONFIG.siteTitle.toUpperCase()}</b>
━━━━━━━━━━━━━━━━━━━━━━━━
✅ Conexión activa entre el servidor v3.0 y Telegram.
📅 <b>Fecha y Hora:</b> ${formatDateTime(now)}
📡 <b>Estado actual:</b> ${state.status === 'UP' ? '⚡ ACTIVO (UP)' : (state.status === 'DOWN' ? '🚨 CORTE (DOWN)' : '⏳ VERIFICANDO')}
💾 <b>Almacenamiento:</b> ${storageMode === 'postgresql' ? 'PostgreSQL Persistente' : 'Archivo Local'}
🔔 <b>Suscriptores Web Push:</b> ${state.pushSubscriptions.length}
━━━━━━━━━━━━━━━━━━━━━━━━
<i>Sistema listo para alertas automáticas con reintentos.</i>`;

  const result = await sendTelegramMessage(appendSponsorFooter(testMessage), { maxRetries: 2 });

  if (result.success) {
    return res.json({ success: true, message: '¡Mensaje de prueba enviado con éxito a Telegram!' });
  } else {
    return res.status(500).json({ success: false, error: result.error || 'No se pudo enviar el mensaje a Telegram' });
  }
});

app.post('/api/test-push', async (req, res) => {
  const { key } = req.body || {};
  if (!key || key !== PING_SECRET_KEY) {
    return res.status(401).json({ success: false, error: 'Clave no autorizada o incorrecta' });
  }
  if (!pushEnabled) {
    return res.status(503).json({ success: false, error: 'Web Push no habilitado' });
  }
  if (state.pushSubscriptions.length === 0) {
    return res.status(400).json({ success: false, error: 'No hay dispositivos suscritos aún. Activa las alertas primero en la página.' });
  }

  const result = await sendWebPushToAll({
    title: `🔔 Prueba de Alerta — ${PUBLIC_CONFIG.siteTitle}`,
    body: `Notificaciones Push funcionando correctamente (${formatTimeShort(Date.now())}).`,
    tag: 'powerwatch-test',
    status: 'INFO'
  });

  return res.json({
    success: true,
    message: `Push enviado a ${result.sent} dispositivo(s) (fallidos: ${result.failed}).`,
    ...result
  });
});

app.post('/api/admin/send-weekly-report', async (req, res) => {
  const { key } = req.body || {};
  if (!key || key !== PING_SECRET_KEY) {
    return res.status(401).json({ success: false, error: 'Clave no autorizada o incorrecta' });
  }

  const now = Date.now();
  const analytics = computeAnalytics(now);
  const reportMsg = buildWeeklyReportMessage(analytics, now);
  const result = await sendTelegramMessage(appendSponsorFooter(reportMsg), { maxRetries: 2 });

  if (result.success) {
    state.lastWeeklyReportDate = getVenezuelaDayString(now);
    persistState(true);
    return res.json({ success: true, message: 'Resumen semanal enviado con éxito a Telegram' });
  } else {
    return res.status(500).json({ success: false, error: result.error || 'No se pudo enviar el resumen semanal' });
  }
});

app.post('/api/admin/import-history', (req, res) => {
  const { key, historyLogs } = req.body || {};
  if (!key || key !== PING_SECRET_KEY) {
    return res.status(401).json({ success: false, error: 'Clave no autorizada o incorrecta' });
  }
  if (!Array.isArray(historyLogs) || historyLogs.length === 0) {
    return res.status(400).json({ success: false, error: 'Debes enviar un arreglo válido de historyLogs' });
  }

  const existingIds = new Set(state.historyLogs.map(item => item.id));
  let importedCount = 0;

  for (const ev of historyLogs) {
    if (!ev || !ev.timestamp || !ev.type) continue;
    const id = ev.id || (ev.timestamp.toString(36) + Math.random().toString(36).slice(2, 6));
    if (existingIds.has(id)) continue;
    existingIds.add(id);
    state.historyLogs.push({
      ...ev,
      id,
      timestampFormatted: ev.timestampFormatted || formatDateTime(ev.timestamp)
    });
    importedCount++;
  }

  state.historyLogs.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  if (state.historyLogs.length > MAX_HISTORY_LOGS) {
    state.historyLogs = state.historyLogs.slice(0, MAX_HISTORY_LOGS);
  }

  persistState(true);
  console.log(`📥 [IMPORT] ${importedCount} eventos históricos importados (total: ${state.historyLogs.length}).`);

  return res.json({
    success: true,
    importedCount,
    totalEvents: state.historyLogs.length,
    message: `Se importaron ${importedCount} evento(s) históricos exitosamente.`
  });
});

// Fallback SPA
app.get('*', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Iniciar almacenamiento y servidor
initStorage().then(() => {
  app.listen(PORT, () => {
    console.log('====================================================');
    console.log(`🔋 ${PUBLIC_CONFIG.siteTitle} v3.0 (Sector: ${PUBLIC_CONFIG.sectorName}) en puerto ${PORT}`);
    console.log(`💾 Persistencia: ${storageMode === 'postgresql' ? 'PostgreSQL (Persistente)' : 'state.json (Local)'}`);
    console.log(`🔔 Web Push: ${pushEnabled ? 'Activo' : 'Inactivo'}`);
    console.log(`🕒 Zona Horaria: ${TIMEZONE}`);
    console.log(`⏱️ Arranque: ${BOOT_GRACE_PERIOD_SECONDS}s | Gracia normal: ${GRACE_PERIOD_SECONDS}s`);
    console.log('📡 Keep-Alive endpoint activo: /api/health');
    console.log('====================================================');
  });
}).catch((err) => {
  console.error('❌ Error fatal al iniciar el servidor:', err);
  process.exit(1);
});
