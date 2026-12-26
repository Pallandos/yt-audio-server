import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { Window } from 'happy-dom';

import { loadWebApp } from './web-dom-helpers.js';

function wait(ms = 10) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, message: string) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (check()) return;
    await wait(5);
  }
  throw new Error(`Timed out waiting for ${message}`);
}

function track(id: string, title: string, duration = 120) {
  return {
    videoId: id.padEnd(11, 'x').slice(0, 11),
    title,
    artists: ['Daft Punk'],
    album: 'Discovery',
    duration,
    thumbnail: null,
  };
}

test('mobile dock, views and player sheet operate the local queue and seek', async () => {
  const window = new Window({ url: 'http://localhost/' });
  const html = readFileSync(
    new URL('../src/web/index.html', import.meta.url),
    'utf8',
  ).replace(/<script[^>]*src="\/app\.js"[^>]*><\/script>/, '');
  window.document.write(html);

  const tracks = [
    track('aaaaaaaaaaa', 'One More Time', 120),
    track('bbbbbbbbbbb', 'Aerodynamic', 300),
  ];
  let currentState = {
    queue: tracks,
    currentIndex: 0,
    isPlaying: false,
    currentTime: 0,
    updatedAt: '2026-01-01T00:00:00.000Z',
    currentTrack: tracks[0]!,
  };
  const syncCalls: Array<{
    queue: Array<{ title: string }>;
    currentIndex: number;
    isPlaying: boolean;
    currentTime: number;
  }> = [];
  class FakeEventSource {
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    addEventListener() {}
    close() {}
  }
  (window as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
  (window as unknown as { fetch: unknown }).fetch = async (
    input: string | { toString(): string },
    init?: { method?: string; body?: string },
  ) => {
    const url = new URL(String(input), 'http://localhost');
    let body: unknown;
    if (url.pathname === '/api/health') {
      body = {
        ok: true,
        youtube: { state: 'ready', cookieConfigured: false, poTokenConfigured: true },
        ffmpeg: false,
        authEnabled: false,
      };
    } else if (url.pathname === '/api/state/sync' && init?.method === 'POST') {
      const snapshot = JSON.parse(init.body || '{}') as {
        queue: Array<{ title: string }>;
        currentIndex: number;
        isPlaying: boolean;
        currentTime: number;
      };
      syncCalls.push(snapshot);
      currentState = {
        ...currentState,
        ...snapshot,
        updatedAt: new Date().toISOString(),
        currentTrack: snapshot.queue[snapshot.currentIndex] ?? null,
      } as typeof currentState;
      body = currentState;
    } else if (url.pathname === '/api/state') {
      body = currentState;
    } else {
      body = { ok: true };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
    };
  };

  const audio = window.document.getElementById('audio') as unknown as {
    play: () => Promise<void>;
    pause: () => void;
    load: () => void;
    currentTime: number;
    dispatchEvent: (event: never) => boolean;
  };
  audio.load = () => undefined;
  audio.play = async () => undefined;
  audio.pause = () => undefined;
  const nextAudio = window.document.getElementById('nextAudio') as unknown as {
    play: () => Promise<void>;
    pause: () => void;
    load: () => void;
    currentTime: number;
  };
  nextAudio.load = () => undefined;
  nextAudio.play = async () => undefined;
  nextAudio.pause = () => undefined;
  (window as unknown as { setInterval: unknown }).setInterval = () => 0;
  (window as unknown as { clearInterval: unknown }).clearInterval = () => undefined;
  (window as unknown as { matchMedia: unknown }).matchMedia = () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  });

  const restoreGlobals = await loadWebApp(window);
  try {
    await waitFor(
      () =>
        window.document.getElementById('miniTitle')?.textContent ===
        'One More Time',
      'cold-start snapshot to render in the mini player',
    );

    const body = window.document.body as unknown as HTMLElement;
    const miniTitle = window.document.getElementById('miniTitle') as unknown as HTMLElement;
    const miniToggle = window.document.getElementById('miniToggle') as unknown as HTMLButtonElement;
    const miniOpen = window.document.getElementById('miniOpen') as unknown as HTMLButtonElement;
    const miniProgress = window.document.getElementById('miniProgressFill') as unknown as HTMLElement;
    const btnClose = window.document.getElementById('btnClosePlayer') as unknown as HTMLButtonElement;
    const backdrop = window.document.getElementById('playerBackdrop') as unknown as HTMLElement;
    const queueCount = window.document.getElementById('mobileQueueCount') as unknown as HTMLElement;
    const queueNav = window.document.querySelector(
      '.mobile-nav-btn[data-mobile-view="queue"]',
    ) as unknown as HTMLButtonElement;
    const searchNav = window.document.querySelector(
      '.mobile-nav-btn[data-mobile-view="search"]',
    ) as unknown as HTMLButtonElement;
    const queueList = window.document.getElementById('queueList') as unknown as HTMLElement;
    const seekBar = window.document.getElementById('seekBar') as unknown as HTMLInputElement;
    const currentTimeEl = window.document.getElementById('currentTime') as unknown as HTMLElement;

    assert.equal(body.dataset.mobileView, 'search');
    assert.equal(queueCount.textContent, '2');
    assert.equal(miniTitle.textContent, 'One More Time');
    assert.equal(miniToggle.textContent, '▶');
    assert.equal(miniToggle.disabled, false);

    // Search / Queue bottom tabs switch the active mobile view.
    queueNav.click();
    assert.equal(body.dataset.mobileView, 'queue');
    assert.equal(queueNav.getAttribute('aria-pressed'), 'true');
    assert.equal(searchNav.getAttribute('aria-pressed'), 'false');
    searchNav.click();
    assert.equal(body.dataset.mobileView, 'search');

    // Mini player opens the full sheet; focus is trapped inside visible
    // controls and Escape closes it, restoring focus to the mini player.
    const btnClear = window.document.getElementById('btnClear') as unknown as HTMLButtonElement;
    const btnNext = window.document.getElementById('btnNext') as unknown as HTMLButtonElement;
    const btnRetry = window.document.getElementById('btnRetry') as unknown as HTMLButtonElement;
    assert.equal(btnRetry.hidden, true);
    miniOpen.click();
    assert.ok(body.classList.contains('player-open'));
    assert.equal(backdrop.hidden, false);
    assert.equal(window.document.activeElement, btnClose);
    btnClear.focus();
    assert.equal(window.document.activeElement, btnClear);
    window.document.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }) as never,
    );
    assert.equal(window.document.activeElement, btnClose);
    window.document.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key: 'Tab',
        shiftKey: true,
        bubbles: true,
      }) as never,
    );
    assert.equal(window.document.activeElement, btnClear);
    window.document.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as never,
    );
    assert.equal(body.classList.contains('player-open'), false);
    assert.equal(backdrop.hidden, true);
    assert.equal(window.document.activeElement, miniOpen);
    miniOpen.click();
    btnClose.click();
    assert.equal(body.classList.contains('player-open'), false);

    // Mini play/pause updates the local state and UI immediately, then syncs.
    miniToggle.click();
    await waitFor(() => miniToggle.textContent === '❚❚', 'local play state');
    assert.equal(window.document.getElementById('btnToggle')?.textContent, 'Pause');
    await waitFor(() => syncCalls.length >= 1, 'state sync request');
    assert.equal(syncCalls.at(-1)?.isPlaying, true);

    // Seek updates the local position and progress bar.
    seekBar.value = '500';
    seekBar.dispatchEvent(
      new window.Event('change', { bubbles: true }) as never,
    );
    assert.equal(audio.currentTime, 60);
    assert.equal(currentTimeEl.textContent, '1:00');
    assert.equal(miniProgress.style.width, '50.00%');

    // A foreground/hide flush persists the current playback position.
    audio.currentTime = 72;
    audio.dispatchEvent(new window.Event('timeupdate') as never);
    window.dispatchEvent(new window.Event('pagehide') as never);
    await waitFor(
      () => syncCalls.at(-1)?.currentTime === 72,
      'pagehide position flush',
    );

    // Next swaps to the preloaded 300s track; seeking uses the active
    // element's duration (not the original paused 120s element).
    btnNext.click();
    await waitFor(() => miniTitle.textContent === 'Aerodynamic', 'next track swap');
    seekBar.value = '500';
    seekBar.dispatchEvent(
      new window.Event('change', { bubbles: true }) as never,
    );
    assert.equal(nextAudio.currentTime, 150);
    assert.equal(currentTimeEl.textContent, '2:30');
    assert.equal(miniProgress.style.width, '50.00%');

    // Queue reorder and remove work locally from the queue view.
    const rows = Array.from(queueList.querySelectorAll('.queue-item'));
    assert.equal(rows.length, 2);
    const moveDown = rows[0]!.querySelector('.queue-action-move-down, .btn.icon') as unknown as HTMLButtonElement;
    // Second .icon button is move down; click it via aria-label lookup.
    const downBtn = Array.from(rows[0]!.querySelectorAll('button')).find((btn) =>
      (btn.getAttribute('aria-label') || '').startsWith('Move One More Time down'),
    ) as unknown as HTMLButtonElement;
    assert.ok(downBtn, 'move-down control exists');
    assert.ok(moveDown);
    downBtn.click();
    await waitFor(
      () =>
        Array.from(queueList.querySelectorAll('.queue-title')).map(
          (node) => node.textContent,
        )[0] === 'Aerodynamic',
      'queue reorder in DOM',
    );
    const removeBtn = Array.from(
      queueList.querySelectorAll('.queue-item button'),
    ).find((btn) =>
      (btn.getAttribute('aria-label') || '').startsWith('Remove Aerodynamic'),
    ) as unknown as HTMLButtonElement;
    assert.ok(removeBtn, 'remove control exists');
    removeBtn.click();
    await waitFor(() => queueCount.textContent === '1', 'queue remove');
    await wait(260);
    await waitFor(() => syncCalls.length >= 2, 'persisted queue edit');
    assert.deepEqual(
      syncCalls.at(-1)?.queue.map((item) => item.title),
      ['One More Time'],
    );
  } finally {
    restoreGlobals();
    window.close();
  }
});
