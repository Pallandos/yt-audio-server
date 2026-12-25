import type { Window } from 'happy-dom';

/**
 * Load src/web/app.js as an ES module inside a happy-dom window.
 * The web client is a real module (it imports the player modules), so tests
 * assign the window's browser globals before a fresh module evaluation.
 */
export async function loadWebApp(window: Window): Promise<void> {
  const anyWindow = window as unknown as Record<string, unknown>;
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.window = window;
  globals.document = window.document;
  globals.localStorage = window.localStorage;
  globals.fetch = anyWindow.fetch;
  globals.EventSource = anyWindow.EventSource;
  globals.setInterval = anyWindow.setInterval;
  globals.clearInterval = anyWindow.clearInterval;
  try {
    Object.defineProperty(globals, 'navigator', {
      value: window.navigator,
      configurable: true,
    });
  } catch {
    // Keep Node's navigator if the property cannot be redefined.
  }
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await import(`../src/web/app.js?test=${suffix}`);
}
