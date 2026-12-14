const encoder = new TextEncoder();
const decoder = new TextDecoder();

const HKDF_INFO = encoder.encode('passby-e2ee-v1');

export function isCryptoSupported() {
  return Boolean(
    globalThis.crypto &&
    globalThis.crypto.subtle &&
    typeof globalThis.crypto.getRandomValues === 'function'
  );
}

export function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToBytes(str) {
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Per-conversation ephemeral end-to-end encryption using Web Crypto API:
 *   - Ephemeral ECDH P-256 keypair (non-extractable private key)
 *   - HKDF-SHA256 with per-match random 128-bit salt
 *   - AES-GCM-256 with fresh 96-bit IV per message and role+sequence AAD
 * All cryptographic material stays strictly in volatile memory and is discarded on skip/leave.
 */
export class EphemeralChatCrypto {
  constructor() {
    this.destroy();
  }

  async beginSession({ role, saltBase64 }) {
    this.destroy();

    if (role !== 'a' && role !== 'b') {
      throw new Error('Invalid session role');
    }

    const saltBytes = base64ToBytes(saltBase64);
    if (saltBytes.length < 16) {
      throw new Error('Invalid session salt');
    }

    const generation = ++this.generation;
    this.role = role;
    this.peerRole = role === 'a' ? 'b' : 'a';
    this.saltBytes = saltBytes;

    // Store promise immediately so an early peer key frame can safely await keypair readiness
    this.keyPairPromise = globalThis.crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveBits']
    );

    const keyPair = await this.keyPairPromise;
    if (generation !== this.generation) {
      throw new Error('Session superseded');
    }

    const rawPub = new Uint8Array(
      await globalThis.crypto.subtle.exportKey('raw', keyPair.publicKey)
    );
    return bytesToBase64(rawPub);
  }

  async completeHandshake(peerPublicKeyBase64) {
    const generation = this.generation;
    if (!this.keyPairPromise || !this.saltBytes) {
      throw new Error('Session not initialized');
    }

    const peerRaw = base64ToBytes(peerPublicKeyBase64);
    if (peerRaw.length !== 65 || peerRaw[0] !== 0x04) {
      throw new Error('Invalid peer public key format');
    }

    const keyPair = await this.keyPairPromise;
    if (generation !== this.generation) {
      throw new Error('Session superseded');
    }

    const peerPublicKey = await globalThis.crypto.subtle.importKey(
      'raw',
      peerRaw,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      []
    );

    const sharedBits = await globalThis.crypto.subtle.deriveBits(
      { name: 'ECDH', public: peerPublicKey },
      keyPair.privateKey,
      256
    );

    const hkdfBaseKey = await globalThis.crypto.subtle.importKey(
      'raw',
      sharedBits,
      'HKDF',
      false,
      ['deriveKey']
    );

    const sessionKey = await globalThis.crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: this.saltBytes,
        info: HKDF_INFO,
      },
      hkdfBaseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );

    if (generation !== this.generation) {
      throw new Error('Session superseded');
    }

    this.sessionKey = sessionKey;
    // Drop ephemeral handshake inputs once session key is derived
    this.keyPairPromise = null;
    this.saltBytes = null;
  }

  isReady() {
    return this.sessionKey !== null;
  }

  async encryptText(plaintext) {
    if (!this.sessionKey || !this.role) {
      throw new Error('Encryption not ready');
    }

    this.sendSeq += 1;
    const seq = this.sendSeq;
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const aad = encoder.encode(`passby-v1:${this.role}:${seq}`);
    const data = encoder.encode(plaintext);

    const ciphertext = await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      this.sessionKey,
      data
    );

    return {
      seq,
      iv: bytesToBase64(iv),
      ct: bytesToBase64(new Uint8Array(ciphertext)),
    };
  }

  async decryptText({ seq, iv, ct }) {
    if (!this.sessionKey || !this.peerRole) {
      throw new Error('Encryption not ready');
    }
    if (!Number.isSafeInteger(seq) || seq <= this.lastRecvSeq) {
      throw new Error('Out-of-order or replayed message');
    }

    const ivBytes = base64ToBytes(iv);
    if (ivBytes.length !== 12) {
      throw new Error('Invalid IV length');
    }
    const ctBytes = base64ToBytes(ct);
    const aad = encoder.encode(`passby-v1:${this.peerRole}:${seq}`);

    const plainBuffer = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: ivBytes, additionalData: aad },
      this.sessionKey,
      ctBytes
    );

    this.lastRecvSeq = seq;
    return decoder.decode(plainBuffer);
  }

  destroy() {
    this.generation = (this.generation || 0) + 1;
    this.role = null;
    this.peerRole = null;
    this.saltBytes = null;
    this.keyPairPromise = null;
    this.sessionKey = null;
    this.sendSeq = 0;
    this.lastRecvSeq = 0;
  }
}
