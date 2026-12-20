import assert from 'node:assert/strict';
import test from 'node:test';
import { apply, inject, name } from '../index.js';

function withPlatform(platform, run) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return run();
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
}

test('plugin entry exports its identity and tool dependency', () => {
  assert.equal(name, 'dsh-idm');
  assert.deepEqual(inject, ['tools']);
});

test('apply registers both IDM tools as effects on Windows', () => {
  const registered = [];
  const effects = [];
  const listeners = [];
  const ctx = {
    tools: {
      register(tool) {
        registered.push(tool.name);
        return () => {
          registered.splice(registered.indexOf(tool.name), 1);
        };
      },
    },
    effect(callback, label) {
      const dispose = callback();
      effects.push({ label, dispose });
      return dispose;
    },
    on(name, listener) {
      listeners.push(name);
      return () => {
        listeners.splice(listeners.indexOf(name), 1);
      };
    },
  };
  withPlatform('win32', () => apply(ctx, { idmPath: '', defaultDirectory: '' }));
  assert.deepEqual(registered, ['idm_download', 'idm_status', 'idm_list', 'idm_progress']);
  assert.deepEqual(effects.map((effect) => effect.label), [
    'dsh-idm: idm_download',
    'dsh-idm: idm_status',
    'dsh-idm: idm_list',
    'dsh-idm: idm_progress',
  ]);
  assert.deepEqual(listeners, ['tools/pre-execute']);
  for (const effect of effects) {
    assert.equal(typeof effect.dispose, 'function');
    effect.dispose();
  }
  assert.deepEqual(registered, []);
});

test('apply is a no-op on other platforms and rejects malformed config', () => {
  let touched = false;
  const ctx = {
    tools: {
      register() {
        touched = true;
        return () => {};
      },
    },
    effect(callback) {
      return callback();
    },
    on() {
      touched = true;
    },
  };
  withPlatform('linux', () => apply(ctx, {}));
  assert.equal(touched, false);
  assert.throws(() => apply(ctx, { idmPath: 5 }), (error) => error.code === 'IDM_CONFIG_INVALID');
});

test('apply skips the shell download guard when guardShellDownloads is false', () => {
  const listeners = [];
  const ctx = {
    tools: { register: () => () => {} },
    effect: (callback) => callback(),
    on(name) {
      listeners.push(name);
    },
  };
  withPlatform('win32', () => apply(ctx, { guardShellDownloads: false }));
  assert.deepEqual(listeners, []);
});
