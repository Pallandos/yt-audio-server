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

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Creates a WebPo minter with BotGuard. The challenge occasionally returns
 * no minter callback, so each attempt creates a fresh challenge until one
 * works. The returned minter can mint both session-bound (visitorData) and
 * playback-bound (videoId) tokens.
 *
 * The happy-dom window used while creating the minter is intentionally left on
 * globalThis: the generated minter calls back into that window environment
 * every time it mints a token.
 */
export async function createPoTokenMinter(
  _yt: Innertube,
  config: Config,
): Promise<WebPoMinter> {
  const fetchFunction: typeof fetch = (input, init) => fetch(input, init);
  const previousWindow = (globalThis as Record<string, unknown>).window;
  const previousDocument = (globalThis as Record<string, unknown>).document;
  let lastError: unknown;

  for (let attempt = 1; attempt <= config.poTokenAttempts; attempt++) {
    try {
      const window = new Window({
        width: 1100,
        height: 550,
        console,
        settings: { enableIframePageLoading: true },
      });
      Object.assign(globalThis, {
        window,
        document: window.document,
      });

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

      return await WebPoMinter.create(
        {
          integrityToken,
          estimatedTtlSecs,
          mintRefreshThreshold,
          websafeFallbackToken,
        },
        webPoSignalOutput,
      );
    } catch (error) {
      lastError = error;
      if (attempt < config.poTokenAttempts) {
        await sleep(Math.min(250 * attempt, 1000));
      }
    }
  }

  if (previousWindow === undefined) {
    delete (globalThis as Record<string, unknown>).window;
  } else {
    (globalThis as Record<string, unknown>).window = previousWindow;
  }
  if (previousDocument === undefined) {
    delete (globalThis as Record<string, unknown>).document;
  } else {
    (globalThis as Record<string, unknown>).document = previousDocument;
  }

  throw new Error(
    `Could not generate PoToken minter after ${config.poTokenAttempts} attempts: ${errorMessage(lastError)}`,
  );
}
