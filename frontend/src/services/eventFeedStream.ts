// src/services/eventFeedStream.ts
//
// Cliente SSE del feed de actividad (RF01 E3), compartido por toda la pestaña.
//
// - Una sola conexión por pestaña: el estado vive a nivel de módulo y los
//   componentes se suscriben (ref-count). Montar/desmontar el panel no abre
//   streams nuevos ni vacía la lista.
// - El backend cierra cada stream a los ~25 s ("retry: 3000"). Ese cierre es
//   normal: se pide un ticket nuevo (son de un solo uso) y se reconecta con
//   lastEventId, conservando la lista y deduplicando por id.
// - Con más de 4 streams abiertos el backend responde 503 + Retry-After; se
//   espera ese tiempo (o 5 s) antes de reintentar.
//
// Se usa fetch + ReadableStream en vez de EventSource porque EventSource no
// expone el status HTTP ni Retry-After, y su reconexión automática reutiliza
// la URL con el ticket ya consumido.

import { isAxiosError } from 'axios';
import { ApiService } from './apiService';
import type { FeedEventRecord } from '../types/api';

export type SseConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'error';

export interface EventFeedState {
  events: FeedEventRecord[];
  status: SseConnectionStatus;
  errorMessage: string | null;
}

const KNOWN_EVENT_TYPES = new Set([
  'offer-published',
  'bid-placed',
  'bid-accepted',
  'bid-rejected',
  'wallet-transfer',
  'ledger-reconciled',
  'saga-started',
  'swap-settled',
  'saga-compensated',
  'saga-failed',
  'alert-triggered',
  'alert-resolved',
]);

export const MAX_FEED_ITEMS = 200;
const SNAPSHOT_LIMIT = 30;
const DEFAULT_RETRY_MS = 3000; // el backend anuncia "retry: 3000"
const BUSY_RETRY_MS = 5000; // 503 sin Retry-After legible
const MAX_BACKOFF_MS = 30000;
const FAILURES_BEFORE_WARNING = 3;
const STOP_GRACE_MS = 1000; // tolera desmontaje/montaje inmediato (StrictMode, navegación)

const baseUrl = (
  import.meta.env.VITE_SSE_BASE_URL ||
  import.meta.env.VITE_API_BASE_URL ||
  'http://localhost:3000'
).replace(/\/$/, '');

// ---------------------------------------------------------------------------
// Estado compartido + suscripción (compatible con useSyncExternalStore)
// ---------------------------------------------------------------------------

let state: EventFeedState = { events: [], status: 'connecting', errorMessage: null };
const listeners = new Set<() => void>();

function setState(patch: Partial<EventFeedState>) {
  const next = { ...state, ...patch };
  if (
    next.events === state.events &&
    next.status === state.status &&
    next.errorMessage === state.errorMessage
  ) {
    return;
  }
  state = next;
  listeners.forEach((l) => l());
}

export function getFeedState(): EventFeedState {
  return state;
}

export function subscribeFeedState(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Inserta eventos nuevos al inicio, sin duplicar ids y con tope MAX_FEED_ITEMS. */
function mergeEvents(incoming: FeedEventRecord[]) {
  if (incoming.length === 0) return;
  const known = new Set(state.events.map((e) => e.id).filter(Boolean));
  const fresh: FeedEventRecord[] = [];
  for (const ev of incoming) {
    if (ev.id) {
      if (known.has(ev.id)) continue;
      known.add(ev.id);
      if (ev.id > lastEventId) lastEventId = ev.id;
    }
    fresh.push(ev);
  }
  if (fresh.length === 0) return;

  const merged = [...fresh, ...state.events];
  // Normalmente ya viene en orden; sólo se reordena si hay ids fuera de secuencia.
  const outOfOrder = merged.some((e, i) => i > 0 && e.id && merged[i - 1].id && e.id > merged[i - 1].id);
  if (outOfOrder) merged.sort((a, b) => (b.id || 0) - (a.id || 0));
  setState({ events: merged.slice(0, MAX_FEED_ITEMS) });
}

/** Limpia sólo la vista local; no reinicia lastEventId (no se re-reproducen eventos viejos). */
export function clearFeedEvents() {
  setState({ events: [] });
}

// ---------------------------------------------------------------------------
// Ciclo de conexión
// ---------------------------------------------------------------------------

let lastEventId = 0;
let hydrated = false;
let subscribers = 0;
let running = false;
let generation = 0;
let abortController: AbortController | null = null;
let wakeSleep: (() => void) | null = null;
let stopTimer: ReturnType<typeof setTimeout> | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      if (wakeSleep === done) wakeSleep = null;
      resolve();
    }
    wakeSleep = done;
  });
}

function parseRetryAfter(value: string | null | undefined): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return null;
}

function backoffMs(failures: number): number {
  const base = Math.min(DEFAULT_RETRY_MS * 2 ** Math.max(0, failures - 1), MAX_BACKOFF_MS);
  return base + Math.floor(Math.random() * 500);
}

function handleSseEvent(eventType: string, data: string, id: string | null) {
  if (eventType !== 'message' && !KNOWN_EVENT_TYPES.has(eventType)) return; // heartbeats, etc.
  let parsed: FeedEventRecord;
  try {
    parsed = JSON.parse(data);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object') return;
  const numericId = Number(id || parsed.id || 0);
  mergeEvents([
    {
      ...parsed,
      id: numericId || parsed.id,
      type: parsed.type || eventType,
    },
  ]);
}

/**
 * Lee un cuerpo text/event-stream hasta que el servidor lo cierre.
 * Devuelve el último valor de "retry:" recibido (o null).
 */
async function readEventStream(body: ReadableStream<Uint8Array>): Promise<number | null> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];
  let eventType = '';
  let currentId: string | null = null;
  let retryMs: number | null = null;

  const processLine = (line: string) => {
    if (line === '') {
      if (dataLines.length > 0) {
        handleSseEvent(eventType || 'message', dataLines.join('\n'), currentId);
      }
      dataLines = [];
      eventType = '';
      return;
    }
    if (line.startsWith(':')) return; // comentario / keep-alive
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    if (field === 'data') dataLines.push(value);
    else if (field === 'event') eventType = value;
    else if (field === 'id' && !value.includes('\0')) currentId = value;
    else if (field === 'retry' && /^\d+$/.test(value)) retryMs = Number(value);
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lineBreak = /\r\n|\r|\n/g;
      let start = 0;
      let match: RegExpExecArray | null;
      while ((match = lineBreak.exec(buffer))) {
        // Un "\r" al final del chunk puede ser la mitad de un "\r\n".
        if (match[0] === '\r' && match.index === buffer.length - 1) break;
        processLine(buffer.slice(start, match.index));
        start = lineBreak.lastIndex;
      }
      buffer = buffer.slice(start);
    }
  } finally {
    reader.releaseLock();
  }
  return retryMs;
}

type AttemptOutcome =
  | { kind: 'closed'; retryMs: number } // el stream abrió y el servidor lo cerró (normal)
  | { kind: 'busy'; retryMs: number } // 503 (límite de streams)
  | { kind: 'failed'; reason: string };

async function connectOnce(isCurrent: () => boolean): Promise<AttemptOutcome> {
  let ticket: string;
  try {
    ({ ticket } = await ApiService.createFeedTicket());
  } catch (err) {
    const status = isAxiosError(err) ? err.response?.status : undefined;
    if (isAxiosError(err) && (status === 503 || status === 429)) {
      const wait = parseRetryAfter(String(err.response?.headers?.['retry-after'] ?? ''));
      return { kind: 'busy', retryMs: wait ?? BUSY_RETRY_MS };
    }
    return { kind: 'failed', reason: `ticket ${status ?? (err instanceof Error ? err.message : 'error')}` };
  }
  if (!isCurrent()) return { kind: 'closed', retryMs: 0 };

  const params = new URLSearchParams({ ticket });
  if (lastEventId > 0) params.set('lastEventId', String(lastEventId));

  const controller = new AbortController();
  abortController = controller;

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/events/stream?${params.toString()}`, {
      headers: { Accept: 'text/event-stream' },
      cache: 'no-store',
      signal: controller.signal,
    });
  } catch (err) {
    return { kind: 'failed', reason: err instanceof Error ? err.message : 'network error' };
  }

  if (response.status === 503) {
    response.body?.cancel().catch(() => {});
    const wait = parseRetryAfter(response.headers.get('Retry-After'));
    return { kind: 'busy', retryMs: wait ?? BUSY_RETRY_MS };
  }
  if (!response.ok || !response.body) {
    response.body?.cancel().catch(() => {});
    return { kind: 'failed', reason: `stream HTTP ${response.status}` };
  }

  // Conectado.
  if (isCurrent()) setState({ status: 'connected', errorMessage: null });

  let retryMs: number | null = null;
  try {
    retryMs = await readEventStream(response.body);
  } catch {
    // Corte de red a mitad de stream: se trata igual que un cierre normal;
    // si la reconexión falla, cuenta como fallo en el siguiente intento.
  } finally {
    if (abortController === controller) abortController = null;
  }
  return { kind: 'closed', retryMs: retryMs ?? DEFAULT_RETRY_MS };
}

async function runLoop(myGeneration: number) {
  const isCurrent = () => running && generation === myGeneration;
  let failures = 0;
  let warned = false;

  if (!hydrated) {
    try {
      const snapshot = await ApiService.getFeedSnapshot(SNAPSHOT_LIMIT);
      if (!isCurrent()) return;
      mergeEvents([...snapshot].sort((a, b) => b.id - a.id));
      hydrated = true;
    } catch {
      // Sin snapshot igual se puede abrir el stream; se reintenta en el próximo start().
    }
  }

  while (isCurrent()) {
    const outcome = await connectOnce(isCurrent);
    if (!isCurrent()) return;

    let delay: number;
    if (outcome.kind === 'closed') {
      // Cierre normal del servidor (~25 s): reconectar en silencio.
      if (warned) console.info('[feed SSE] conexión restablecida');
      failures = 0;
      warned = false;
      delay = outcome.retryMs;
    } else {
      failures += 1;
      delay = outcome.kind === 'busy' ? Math.max(outcome.retryMs, 1000) : backoffMs(failures);

      if (failures >= FAILURES_BEFORE_WARNING) {
        const seconds = Math.round(delay / 1000);
        setState({
          status: 'error',
          errorMessage:
            outcome.kind === 'busy'
              ? `Servidor de eventos ocupado (503). Reintentando en ${seconds}s…`
              : `No se pudo conectar al feed en vivo (${failures} intentos). Reintentando en ${seconds}s…`,
        });
        if (!warned) {
          console.warn(`[feed SSE] ${failures} intentos fallidos seguidos; último: ${outcome.kind === 'busy' ? '503' : outcome.reason}`);
          warned = true;
        }
      }
    }

    await sleep(delay);
  }
}

function start() {
  if (running) return;
  running = true;
  generation += 1;
  if (state.status !== 'connected') setState({ status: 'connecting', errorMessage: null });
  void runLoop(generation);
}

function stop() {
  running = false;
  generation += 1;
  abortController?.abort();
  abortController = null;
  wakeSleep?.();
}

/**
 * Registra un consumidor del feed. La conexión se abre con el primer consumidor
 * y se cierra (con un pequeño margen) cuando ya no queda ninguno.
 */
export function acquireEventFeed(): () => void {
  subscribers += 1;
  if (stopTimer) {
    clearTimeout(stopTimer);
    stopTimer = null;
  }
  start();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    subscribers -= 1;
    if (subscribers === 0) {
      stopTimer = setTimeout(() => {
        stopTimer = null;
        if (subscribers === 0) stop();
      }, STOP_GRACE_MS);
    }
  };
}
