#!/usr/bin/env node
/**
 * Generate a P-256 VAPID key pair for Web Push (iOS Safari PWA + Supabase Edge Function).
 * Uses Node.js built-in crypto — zero external dependencies.
 */
import crypto from 'node:crypto';

const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
  namedCurve: 'P-256',
});

const publicJwk = publicKey.export({ format: 'jwk' });
const privateJwk = privateKey.export({ format: 'jwk' });

// Uncompressed EC point (0x04 || x || y) in Base64URL format for browser PushManager.subscribe()
const xBuf = Buffer.from(publicJwk.x, 'base64url');
const yBuf = Buffer.from(publicJwk.y, 'base64url');
const applicationServerKey = Buffer.concat([Buffer.from([0x04]), xBuf, yBuf]).toString('base64url');

const vapidKeysJson = JSON.stringify({
  publicKey: {
    kty: publicJwk.kty,
    crv: publicJwk.crv,
    x: publicJwk.x,
    y: publicJwk.y,
    ext: true,
    key_ops: ['verify'],
  },
  privateKey: {
    kty: privateJwk.kty,
    crv: privateJwk.crv,
    x: privateJwk.x,
    y: privateJwk.y,
    d: privateJwk.d,
    ext: true,
    key_ops: ['sign'],
  },
});

console.log('=== 1. iPhone PWA / GitHub Actions Secret (VITE_VAPID_PUBLIC_KEY) ===');
console.log(applicationServerKey);
console.log('');
console.log('=== 2. Supabase Edge Function Secret (VAPID_KEYS_JSON) ===');
console.log(vapidKeysJson);
console.log('');
console.log('※ VAPID_KEYS_JSON は秘密鍵を含みます。Git には絶対にコミットしないでください。');
