// Генерує пару VAPID-ключів для Web Push.
// Виводить JSON: { publicKey (base64url, raw), privateJwk (рядок JWK) }.
const { webcrypto: crypto } = await import('node:crypto');
const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const raw = Buffer.from(await crypto.subtle.exportKey('raw', kp.publicKey));
const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
const publicKey = raw.toString('base64url');
console.log(JSON.stringify({ publicKey, privateJwk: JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }) }));
