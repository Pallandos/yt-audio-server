import { BotGuardClient, getChallenge } from 'bgutils-js/botguard';
import type { WebPoSignalOutput } from 'bgutils-js/shared-types';
import { buildURL, getHeaders } from 'bgutils-js/utils';
import { WebPoMinter } from 'bgutils-js/webpo';
import { Window } from 'happy-dom';
import { Platform, type Innertube, type Types } from 'youtubei.js';

import type { Config } from '../config.js';
import { errorMessage } from '../errors.js';

// youtubei.js needs a JS evaluator to decipher stream URLs. This mirrors the
// evaluator used by the Electron downloader plugin.
Platform.shim.eval = (
  data: Types.BuildScriptResult,
  env: Record<string, Types.VMPrimative>,
) => {
  const properties = [];
  if (env.n) {
    properties.push(`n: exportedVars.nFunction("${env.n}")`);
  }
  if (env.sig) {
    properties.push(`sig: exportedVars.sigFunction("${env.sig}")`);
  }
  const code = `${data.output}\nreturn { ${properties.join(', ')} }`;
  // oxlint-disable-next-line typescript/no-implied-eval
  return new Function(code)();
};

const REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';

interface SavedGlobals {
  hadWindow: boolean;
  windowValue: unknown;
  hadDocument: boolean;
  documentValue: unknown;
}

let managedWindow: Window | null = null;
let originalGlobals: SavedGlobals | null = null;
let creationChain: Promise<unknown> = Promise.resolve();

function captureGlobals(): SavedGlobals {
  const target = globalThis as Record<string, unknown>;
  return {
    hadWindow: Object.prototype.hasOwnProperty.call(target, 'window'),
    windowValue: target.window,
    hadDocument: Object.prototype.hasOwnProperty.call(target, 'document'),
    documentValue: target.document,
  };
}

function applyGlobals(window: Window | null, saved: SavedGlobals | null): void {
  const target = globalThis as Record<string, unknown>;
  if (window) {
    target.window = window;
    target.document = window.document;
    return;
  }
  if (!saved) return;
  if (saved.hadWindow) target.window = saved.windowValue;
  else delete target.window;
  if (saved.hadDocument) target.document = saved.documentValue;
  else delete target.document;
}

function safeCloseWindow(window: Window | null): void {
  if (!window) return;
  try {
    window.close();
  } catch {
    // ignore happy-dom close failures
  }
}

/**
 * Restores globalThis.window/document to whatever existed before the managed
 * BotGuard window was installed. Minting only works while the active window
 * stays installed, so this is called on minter refresh, failure and shutdown.
 */
export function disposePoTokenGlobals(): void {
  if (!managedWindow && !originalGlobals) return;
  safeCloseWindow(managedWindow);
  managedWindow = null;
  applyGlobals(null, originalGlobals);
  originalGlobals = null;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function createMinterAttempts(
  config: Config,
): Promise<WebPoMinter> {
  const fetchFunction: typeof fetch = (input, init) => fetch(input, init);
  const globalsBeforeCall = captureGlobals();
  let lastError: unknown;
  let attemptWindow: Window | null = null;

  for (let attempt = 1; attempt <= config.poTokenAttempts; attempt++) {
    // Close a previous failed attempt's window before installing a new one,
    // but keep the original globals snapshot for restoration on failure.
    safeCloseWindow(attemptWindow);
    attemptWindow = null;

    try {
      const window = new Window({
        width: 1100,
        height: 550,
        console,
        settings: { enableIframePageLoading: true },
      });
      attemptWindow = window;
      applyGlobals(window, null);

      const challenge = await getChallenge({
        requestKey: REQUEST_KEY,
        fetchFunction,
      });
      const interpreterJavascript =
        challenge.interpreterJavascript
          ?.privateDoNotAccessOrElseSafeScriptWrappedValue;
      if (!interpreterJavascript) {
        throw new Error('BotGuard challenge had no interpreter script');
      }

      // oxlint-disable-next-line typescript/no-implied-eval
      new Function(interpreterJavascript)();

      const botguard = await BotGuardClient.create({
        program: challenge.program,
        globalName: challenge.globalName,
        globalObject: globalThis,
      });

      const webPoSignalOutput: WebPoSignalOutput = [];
      const botguardResponse = await botguard.snapshot({
        webPoSignalOutput,
      });

      if (!webPoSignalOutput[0]) {
        lastError = new Error('BotGuard returned no WebPo minter');
        continue;
      }

      const integrityResponse = await fetchFunction(buildURL('GenerateIT'), {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify([REQUEST_KEY, botguardResponse]),
      });
      if (!integrityResponse.ok) {
        throw new Error(
          `Integrity token request failed with HTTP ${integrityResponse.status}`,
        );
      }

      const [
        integrityToken,
        estimatedTtlSecs,
        mintRefreshThreshold,
        websafeFallbackToken,
      ] = (await integrityResponse.json()) as [
        string | null | undefined,
        number | undefined,
        number | undefined,
        string | undefined,
      ];

      if (!integrityToken) {
        lastError = new Error('BotGuard returned no integrity token');
        continue;
      }

      const minter = await WebPoMinter.create(
        {
          integrityToken,
          estimatedTtlSecs,
          mintRefreshThreshold,
          websafeFallbackToken,
        },
        webPoSignalOutput,
      );

      // Success: keep this window installed for repeated mints, replace any
      // previously active managed window, and remember the true original
      // globals for later disposal.
      if (!originalGlobals) originalGlobals = globalsBeforeCall;
      const previousManaged = managedWindow;
      managedWindow = window;
      attemptWindow = null;
      if (previousManaged && previousManaged !== window) {
        safeCloseWindow(previousManaged);
      }
      return minter;
    } catch (error) {
      lastError = error;
      // Restore the globals from before this call on failure; a previous
      // successful minter (if any) keeps working with its own window.
      safeCloseWindow(attemptWindow);
      attemptWindow = null;
      applyGlobals(
        managedWindow,
        managedWindow ? null : (originalGlobals ?? globalsBeforeCall),
      );
      if (attempt < config.poTokenAttempts) {
        await sleep(Math.min(250 * attempt, 1000));
      }
    }
  }

  // All attempts failed: make sure no failed attempt window is left behind.
  if (!managedWindow) {
    applyGlobals(null, originalGlobals ?? globalsBeforeCall);
    originalGlobals = null;
  }
  throw new Error(
    `Could not generate PoToken minter after ${config.poTokenAttempts} attempts: ${errorMessage(lastError)}`,
  );
}

/**
 * Creates a WebPo minter with BotGuard. The challenge occasionally returns
 * no minter callback, so each attempt creates a fresh challenge until one
 * works. The returned minter can mint both session-bound (visitorData) and
 * playback-bound (videoId) tokens.
 *
 * The happy-dom window is kept installed on globalThis while the minter is
 * active because the generated minter calls back into that environment every
 * time it mints a token. Creation calls are serialized so overlapping calls
 * cannot swap the global window out from under each other.
 */
export function createPoTokenMinter(
  _yt: Innertube,
  config: Config,
): Promise<WebPoMinter> {
  const run = creationChain.then(
    () => createMinterAttempts(config),
    () => createMinterAttempts(config),
  );
  creationChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** @internal for diagnostics/tests */
export function hasManagedPoTokenWindow(): boolean {
  return managedWindow !== null;
}
