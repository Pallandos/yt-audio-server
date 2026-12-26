import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { Window } from 'happy-dom';

import { loadWebApp } from './web-dom-helpers.js';

const QUEUE_SIZE = 300;

function makeState(count = QUEUE_SIZE) {
  const queue = Array.from({ length: count }, (_, index) => ({
    videoId: `vid${String(index).padStart(8, '0')}`,
    title: `Track ${index}`,
    artists: ['Artist'],
    album: 'Album',
    duration: 120 + index,
    thumbnail: `https://lh3.googleusercontent.com/thumb${index}=w544-h544-l90-rj`,
  }));
  return {
    queue,
    currentIndex: 0,
    isPlaying: false,
    updatedAt: new Date().toISOString(),
    currentTrack: queue[0] ?? null,
  };
}

test('queue updates reuse rows, images and handlers instead of rebuilding the DOM', async (t) => {
  const window = new Window({ url: 'http://localhost/' });
  const html = readFileSync(
    new URL('../src/web/index.html', import.meta.url),
    'utf8',
  ).replace(/<script[^>]*src="\/app\.js"[^>]*><\/script>/, '');
  window.document.write(html);

  const state = makeState();
  let currentState = state;
  const sources: Array<{
    url: string;
    addEventListener: (type: string, fn: (event: unknown) => void) => void;
    emit: (type: string, data: string) => void;
    close: () => void;
  }> = [];
  class FakeEventSource {
    url: string;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readonly #listeners = new Map<string, Set<(event: unknown) => void>>();
    constructor(url: string) {
      this.url = url;
      sources.push(this as never);
    }
    addEventListener(type: string, fn: (event: unknown) => void) {
      const set = this.#listeners.get(type) ?? new Set();
      set.add(fn);
      this.#listeners.set(type, set);
    }
    emit(type: string, data: string) {
      const event = { data };
      for (const listener of this.#listeners.get(type) ?? []) listener(event);
    }
    close() {
      this.#listeners.clear();
    }
  }
  (window as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
  const fetchCalls: string[] = [];
  (window as unknown as { fetch: unknown }).fetch = async (
    input: string | { toString(): string },
    _init?: unknown,
  ) => {
    const url = String(input);
    fetchCalls.push(url);
    const body = url.startsWith('/api/health')
      ? {
          ok: true,
          youtube: {
            state: 'ready',
            cookieConfigured: false,
            poTokenConfigured: true,
          },
          ffmpeg: true,
          authEnabled: false,
        }
      : url.startsWith('/api/state/sync')
        ? { ...currentState, updatedAt: new Date().toISOString() }
        : currentState;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
    };
  };

  const audio = window.document.getElementById('audio') as unknown as {
    load: () => void;
    play: () => Promise<void>;
    pause: () => void;
  };
  audio.load = () => undefined;
  audio.play = async () => undefined;
  audio.pause = () => undefined;
  // The app registers polling intervals; keep them from holding the test
  // process open beyond the check itself.
  (window as unknown as { setInterval: unknown }).setInterval = () => 0;
  (window as unknown as { clearInterval: unknown }).clearInterval = () => undefined;

  const restoreGlobals = await loadWebApp(window);
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    const queueList = window.document.getElementById('queueList')!;
    assert.equal(queueList.children.length, QUEUE_SIZE);
    assert.ok(sources.length >= 1);
    assert.equal(sources[0]!.url, '/api/events');

    const rowsBefore = Array.from(queueList.children);
    const rowByKey = new Map(
      rowsBefore.map((row) => [(row as unknown as HTMLElement).dataset.queueKey!, row]),
    );
    const imageByKey = new Map(
      rowsBefore.map((row) => [
        (row as unknown as HTMLElement).dataset.queueKey!,
        row.querySelector('img')!,
      ]),
    );
    for (const row of rowsBefore) {
      const key = (row as unknown as HTMLElement).dataset.queueKey!;
      const image = row.querySelector('img')!;
      assert.ok(image, `row ${key} should have a thumbnail`);
      assert.match(
        image.getAttribute('src') ?? '',
        /googleusercontent\.com\/.*=w\d+-h\d+-l90-rj$/,
        'thumbnail URL should request a display-sized image',
      );
      assert.equal(image.getAttribute('width'), '44');
      assert.equal(image.getAttribute('height'), '44');
    }

    // Remove a middle track and move the current index; unchanged rows and
    // their images must be the exact same DOM nodes.
    const nextState = makeState();
    nextState.queue.splice(2, 1);
    nextState.currentIndex = 5;
    nextState.currentTrack = nextState.queue[5] ?? null;
    const startedAt = performance.now();
    sources[0]!.emit('state', JSON.stringify(nextState));
    const updateMs = performance.now() - startedAt;
    assert.equal(queueList.children.length, QUEUE_SIZE - 1);
    const removedKey = `${state.queue[2]!.videoId}#0`;
    const afterRows = Array.from(queueList.children);
    assert.ok(
      !afterRows.some(
        (row) => (row as unknown as HTMLElement).dataset.queueKey === removedKey,
      ),
    );
    const afterByKey = new Map(
      afterRows.map((row) => [(row as unknown as HTMLElement).dataset.queueKey!, row]),
    );
    for (const [key, row] of rowByKey) {
      if (key === removedKey) continue;
      assert.ok(afterByKey.get(key) === row, `row ${key} should be reused`);
      assert.ok(
        row.querySelector('img') === imageByKey.get(key),
        `thumbnail for ${key} should not be recreated`,
      );
    }

    // Reorder with a move: every row element and image is reused.
    const movedState = makeState();
    movedState.queue.splice(2, 1);
    movedState.currentIndex = 5;
    const [moved] = movedState.queue.splice(10, 1);
    movedState.queue.splice(0, 0, moved!);
    movedState.currentTrack = movedState.queue[5] ?? null;
    sources[0]!.emit('state', JSON.stringify(movedState));
    const reorderedRows = Array.from(queueList.children);
    assert.equal(reorderedRows.length, QUEUE_SIZE - 1);
    for (const row of afterRows) {
      if ((row as unknown as HTMLElement).dataset.queueKey === removedKey) continue;
      assert.ok(
        reorderedRows.includes(row),
        'reorder should move existing rows rather than recreate them',
      );
    }
    const firstKey = (reorderedRows[0] as unknown as HTMLElement).dataset.queueKey;
    assert.equal(firstKey, moved!.videoId + '#0');

    // Selecting a track only toggles the current class; DOM nodes stay put.
    const selectedState = {
      ...movedState,
      currentIndex: 3,
      currentTrack: movedState.queue[3] ?? null,
    };
    sources[0]!.emit('state', JSON.stringify(selectedState));
    const selectedRows = Array.from(queueList.children);
    assert.equal(selectedRows.length, reorderedRows.length);
    for (let index = 0; index < reorderedRows.length; index += 1) {
      assert.ok(
        selectedRows[index] === reorderedRows[index],
        `row ${index} should remain in place on selection change`,
      );
    }

    t.diagnostic(
      `queue=${QUEUE_SIZE} removeUpdateMs=${updateMs.toFixed(2)} fetchCalls=${fetchCalls.length}`,
    );
  } finally {
    restoreGlobals();
    window.close();
  }
});
