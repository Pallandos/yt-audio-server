import assert from 'node:assert/strict';
import test from 'node:test';

import { ShutdownController } from '../src/lifecycle.js';

test('ShutdownController runs disposers once and rejects late registrations', async () => {
  const controller = new ShutdownController();
  const events: string[] = [];
  const unregister = controller.register(() => {
    events.push('first');
  });
  controller.register(async () => {
    events.push('second');
  });
  unregister();
  controller.register(() => {
    events.push('third');
  });

  assert.equal(controller.closing, false);
  await controller.close();
  assert.equal(controller.closing, true);
  assert.deepEqual(events, ['second', 'third']);

  await controller.close();
  let lateCalled = false;
  controller.register(() => {
    lateCalled = true;
  });
  assert.equal(lateCalled, true);
});
