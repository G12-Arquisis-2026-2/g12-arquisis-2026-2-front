import { useEffect, useSyncExternalStore } from 'react';
import {
  acquireEventFeed,
  clearFeedEvents,
  getFeedState,
  subscribeFeedState,
} from '../services/eventFeedStream';

export type { SseConnectionStatus } from '../services/eventFeedStream';

/**
 * Feed de actividad en vivo (SSE). Todos los componentes que usan este hook
 * comparten una única conexión por pestaña y la misma lista de eventos; las
 * reconexiones (cierre normal cada ~25 s) no vacían la lista.
 */
export function useEventFeed(enabled = true) {
  const { events, status, errorMessage } = useSyncExternalStore(subscribeFeedState, getFeedState);

  useEffect(() => {
    if (!enabled) return;
    return acquireEventFeed();
  }, [enabled]);

  return {
    events,
    status,
    errorMessage,
    clearFeed: clearFeedEvents,
  };
}
