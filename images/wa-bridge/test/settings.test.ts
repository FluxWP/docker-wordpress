import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoReadKeys, normalizeSettings } from '../src/config.ts';

const msg = (remoteJid: string, fromMe = false) => ({ key: { remoteJid, id: 'A1', fromMe }, message: { conversation: 'hi' } });

test('autoReadKeys: readMessages marks incoming chat messages only', () => {
  const s = normalizeSettings({ readMessages: true });
  assert.equal(autoReadKeys(s, 'messages.upsert', msg('905@s.whatsapp.net')).length, 1);
  assert.equal(autoReadKeys(s, 'messages.upsert', msg('905@s.whatsapp.net', true)).length, 0);
  assert.equal(autoReadKeys(s, 'messages.upsert', msg('status@broadcast')).length, 0);
  assert.equal(autoReadKeys(s, 'send.message', msg('905@s.whatsapp.net')).length, 0);
});

test('autoReadKeys: readStatus marks status updates only', () => {
  const s = normalizeSettings({ readStatus: true });
  assert.equal(autoReadKeys(s, 'messages.upsert', msg('status@broadcast')).length, 1);
  assert.equal(autoReadKeys(s, 'messages.upsert', msg('905@s.whatsapp.net')).length, 0);
});

test('autoReadKeys: nothing when settings are off or missing', () => {
  assert.equal(autoReadKeys(undefined, 'messages.upsert', msg('905@s.whatsapp.net')).length, 0);
  assert.equal(autoReadKeys(normalizeSettings({}), 'messages.upsert', msg('905@s.whatsapp.net')).length, 0);
});
