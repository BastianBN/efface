import crypto from 'node:crypto';

/**
 * Pure in-memory stranger matchmaking & ephemeral room relay.
 * Holds zero chat history, zero IP addresses, and discards all references on disconnect/skip.
 */
export class ChatMatcher {
  constructor({ rematchCooldownMs = 2500, onMatch = null, onChatEnded = null } = {}) {
    this.rematchCooldownMs = rematchCooldownMs;
    this.onMatch = onMatch;
    this.onChatEnded = onChatEnded;
    this.clients = new Map(); // id -> client record
    this.queue = []; // array of client ids waiting to be paired
    this.cooldownTimers = new Map(); // client id -> timeout handle
  }

  register(country, sendFn) {
    const id = crypto.randomUUID();
    const client = {
      id,
      country,
      send: sendFn,
      state: 'idle', // 'idle' | 'waiting' | 'chatting'
      partnerId: null,
      roomRole: null,
      roomStartedAt: 0,
      keySentInRoom: false,
      lastPartnerId: null,
      lastPartnerEndedAt: 0,
    };
    this.clients.set(id, client);
    return id;
  }

  unregister(clientId) {
    const client = this.clients.get(clientId);
    if (!client) return;

    this.#clearCooldownTimer(clientId);
    this.#removeFromQueue(clientId);

    if (client.state === 'chatting' && client.partnerId) {
      this.#endPair(client, 'partner_left');
    }

    this.clients.delete(clientId);
  }

  join(clientId, now = Date.now()) {
    const client = this.clients.get(clientId);
    if (!client) return;
    if (client.state !== 'idle') return;

    client.state = 'waiting';
    client.send({ type: 'waiting' });
    this.#enqueueAndMatch(client, now);
  }

  skip(clientId, now = Date.now()) {
    const client = this.clients.get(clientId);
    if (!client) return;

    if (client.state === 'chatting' && client.partnerId) {
      this.#endPair(client, 'partner_left', now);
      client.state = 'waiting';
      client.send({ type: 'waiting' });
      this.#enqueueAndMatch(client, now);
    } else if (client.state === 'idle') {
      this.join(clientId, now);
    }
  }

  leave(clientId, now = Date.now()) {
    const client = this.clients.get(clientId);
    if (!client) return;

    this.#clearCooldownTimer(clientId);
    this.#removeFromQueue(clientId);

    if (client.state === 'chatting' && client.partnerId) {
      this.#endPair(client, 'partner_left', now);
    } else {
      client.state = 'idle';
    }
    client.send({ type: 'idle' });
  }

  relayKey(clientId, pub) {
    const client = this.clients.get(clientId);
    if (!client || client.state !== 'chatting' || !client.partnerId) {
      return false;
    }
    if (client.keySentInRoom) {
      return false;
    }
    const partner = this.clients.get(client.partnerId);
    if (!partner || partner.partnerId !== client.id) {
      return false;
    }
    client.keySentInRoom = true;
    partner.send({ type: 'key', pub });
    return true;
  }

  relayMessage(clientId, frame) {
    const client = this.clients.get(clientId);
    if (!client || client.state !== 'chatting' || !client.partnerId) {
      return false;
    }
    const partner = this.clients.get(client.partnerId);
    if (!partner || partner.partnerId !== client.id) {
      return false;
    }
    // Relay opaque encrypted payload only; never inspect or retain.
    partner.send({
      type: 'msg',
      seq: frame.seq,
      iv: frame.iv,
      ct: frame.ct,
    });
    return true;
  }

  relayTyping(clientId, active) {
    const client = this.clients.get(clientId);
    if (!client || client.state !== 'chatting' || !client.partnerId) {
      return false;
    }
    const partner = this.clients.get(client.partnerId);
    if (!partner || partner.partnerId !== client.id) {
      return false;
    }
    partner.send({ type: 'typing', active: Boolean(active) });
    return true;
  }

  getStats() {
    return {
      connected: this.clients.size,
      waiting: this.queue.length,
    };
  }

  getDetailedStats() {
    let waiting = 0;
    let chatting = 0;
    let idle = 0;
    const countries = {};

    for (const client of this.clients.values()) {
      if (client.state === 'waiting') waiting += 1;
      else if (client.state === 'chatting') chatting += 1;
      else idle += 1;

      const code = client.country?.code || 'XX';
      countries[code] = (countries[code] || 0) + 1;
    }

    return {
      connected: this.clients.size,
      waiting,
      chatting,
      activeRooms: Math.floor(chatting / 2),
      idle,
      countries,
    };
  }

  dispose() {
    for (const timer of this.cooldownTimers.values()) {
      clearTimeout(timer);
    }
    this.cooldownTimers.clear();
    this.queue.length = 0;
    this.clients.clear();
  }

  #isRecentPair(a, b, now) {
    if (this.rematchCooldownMs <= 0) return false;
    const aRecent = a.lastPartnerId === b.id && (now - a.lastPartnerEndedAt) < this.rematchCooldownMs;
    const bRecent = b.lastPartnerId === a.id && (now - b.lastPartnerEndedAt) < this.rematchCooldownMs;
    return aRecent || bRecent;
  }

  #enqueueAndMatch(client, now = Date.now()) {
    this.#removeFromQueue(client.id);
    this.#clearCooldownTimer(client.id);

    let bestIndex = -1;
    let fallbackIndex = -1;
    let earliestCooldownWait = Infinity;

    for (let i = 0; i < this.queue.length; i += 1) {
      const candidateId = this.queue[i];
      const candidate = this.clients.get(candidateId);
      if (!candidate || candidate.state !== 'waiting' || candidate.id === client.id) {
        continue;
      }

      if (!this.#isRecentPair(client, candidate, now)) {
        bestIndex = i;
        break;
      }

      if (fallbackIndex === -1) {
        fallbackIndex = i;
        const waitA = client.lastPartnerId === candidate.id
          ? this.rematchCooldownMs - (now - client.lastPartnerEndedAt)
          : 0;
        const waitB = candidate.lastPartnerId === client.id
          ? this.rematchCooldownMs - (now - candidate.lastPartnerEndedAt)
          : 0;
        earliestCooldownWait = Math.max(50, waitA, waitB);
      }
    }

    if (bestIndex !== -1) {
      const [partnerId] = this.queue.splice(bestIndex, 1);
      const partner = this.clients.get(partnerId);
      this.#clearCooldownTimer(partnerId);
      this.#pair(client, partner);
      return;
    }

    this.queue.push(client.id);

    // If the only waiting stranger is a recent partner, retry once the brief cooldown expires
    // so 2-user environments never deadlock while busier pools prefer fresh strangers.
    if (fallbackIndex !== -1 && Number.isFinite(earliestCooldownWait)) {
      const timer = setTimeout(() => {
        this.cooldownTimers.delete(client.id);
        const current = this.clients.get(client.id);
        if (current && current.state === 'waiting') {
          this.#enqueueAndMatch(current, Date.now());
        }
      }, earliestCooldownWait);
      if (typeof timer.unref === 'function') timer.unref();
      this.cooldownTimers.set(client.id, timer);
    }
  }

  #pair(a, b) {
    const salt = crypto.randomBytes(16).toString('base64');
    const startedAt = Date.now();

    a.state = 'chatting';
    a.partnerId = b.id;
    a.roomRole = 'a';
    a.roomStartedAt = startedAt;
    a.keySentInRoom = false;

    b.state = 'chatting';
    b.partnerId = a.id;
    b.roomRole = 'b';
    b.roomStartedAt = startedAt;
    b.keySentInRoom = false;

    a.send({
      type: 'matched',
      role: 'a',
      salt,
      peerCountry: b.country,
    });

    b.send({
      type: 'matched',
      role: 'b',
      salt,
      peerCountry: a.country,
    });

    if (typeof this.onMatch === 'function') {
      this.onMatch();
    }
  }

  #endPair(initiator, reasonForPartner, now = Date.now()) {
    const partnerId = initiator.partnerId;
    const durationMs = initiator.roomStartedAt > 0 ? Math.max(0, now - initiator.roomStartedAt) : 0;
    initiator.partnerId = null;
    initiator.roomRole = null;
    initiator.roomStartedAt = 0;
    initiator.keySentInRoom = false;
    initiator.state = 'idle';

    if (!partnerId) return;

    initiator.lastPartnerId = partnerId;
    initiator.lastPartnerEndedAt = now;

    const partner = this.clients.get(partnerId);
    if (partner && partner.partnerId === initiator.id) {
      partner.partnerId = null;
      partner.roomRole = null;
      partner.roomStartedAt = 0;
      partner.keySentInRoom = false;
      partner.state = 'idle';
      partner.lastPartnerId = initiator.id;
      partner.lastPartnerEndedAt = now;
      partner.send({ type: reasonForPartner });
    }

    if (typeof this.onChatEnded === 'function') {
      this.onChatEnded(durationMs);
    }
  }

  #removeFromQueue(clientId) {
    const idx = this.queue.indexOf(clientId);
    if (idx !== -1) {
      this.queue.splice(idx, 1);
    }
  }

  #clearCooldownTimer(clientId) {
    const timer = this.cooldownTimers.get(clientId);
    if (timer) {
      clearTimeout(timer);
      this.cooldownTimers.delete(clientId);
    }
  }
}
