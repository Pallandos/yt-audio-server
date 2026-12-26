import type { Window } from 'happy-dom';

const GLOBAL_KEYS = [
  'window',
  'document',
  'localStorage',
  'fetch',
  'EventSource',
  'setInterval',
  'clearInterval',
  'navigator',
] as const;

/**
 * Load src/web/app.js as an ES module inside a happy-dom window.
 * The web client is a real module (it imports the player modules), so tests
 * assign the window's browser globals before a fresh module evaluation. The
 * returned restore function puts every global back so tests cannot leak into
 * each other.
 */
export async function loadWebApp(
  window: Window,
): Promise<() => void> {
  const anyWindow = window as unknown as Record<string, unknown>;
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const values: Record<string, unknown> = {
    window,
    document: window.document,
    localStorage: window.localStorage,
    fetch: anyWindow.fetch,
    EventSource: anyWindow.EventSource,
    setInterval: anyWindow.setInterval,
    clearInterval: anyWindow.clearInterval,
    navigator: window.navigator,
  };
  for (const key of GLOBAL_KEYS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globals, key));
    try {
      Object.defineProperty(globals, key, {
        value: values[key],
        configurable: true,
        writable: true,
        enumerable: true,
      });
    } catch {
      // Keep the existing global if it cannot be redefined.
    }
  }
  const restore = () => {
    for (const key of GLOBAL_KEYS) {
      const descriptor = saved.get(key);
      try {
        if (descriptor) Object.defineProperty(globals, key, descriptor);
        else delete globals[key];
      } catch {
        // Best effort restoration.
      }
    }
  };
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let disposeApp: (() => void) | undefined;
  try {
    const module = (await import(`../src/web/app.js?test=${suffix}`)) as {
      disposeApp?: () => void;
    };
    disposeApp = module.disposeApp;
  } catch (error) {
    restore();
    throw error;
  }
  return () => {
    try {
      disposeApp?.();
    } catch {
      // ignore teardown failures
    }
    restore();
  };
}
