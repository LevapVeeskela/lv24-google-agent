/**
 * Bounded pool of Chrome Gemini tabs for parallel /swarm execution.
 *
 * Keeps 1..4 tabs open (default 3 via LV24_GATEWAY_TABS), preserves
 * conversationKey -> tab affinity, serializes same-key requests and provides
 * withUiLock(fn) for focus-sensitive foreground steps while background answer
 * polling runs concurrently across all tabs.
 */

export const DEFAULT_TAB_POOL_SIZE = 3;
export const MAX_TAB_POOL_SIZE = 4;

export function resolveTabPoolSize(raw = process.env.LV24_GATEWAY_TABS) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_TAB_POOL_SIZE;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) return DEFAULT_TAB_POOL_SIZE;
  return Math.min(value, MAX_TAB_POOL_SIZE);
}

export class TabPool {
  constructor({ maxTabs = resolveTabPoolSize(), openSession } = {}) {
    this.maxTabs = Math.max(1, Math.min(MAX_TAB_POOL_SIZE, Math.floor(Number(maxTabs) || DEFAULT_TAB_POOL_SIZE)));
    this.openSession = openSession;
    this.slots = [];
    this.waiters = [];
    this.openingKeys = new Set();
    this.nextId = 1;
    this.opening = 0;
    this.uiQueue = Promise.resolve();
  }

  isSlotAlive(slot) {
    return Boolean(slot?.session) && slot.session.cdp?.isOpen?.() !== false;
  }

  withUiLock(task) {
    const run = this.uiQueue.then(task, task);
    this.uiQueue = run.catch(() => {});
    return run;
  }

  safeCloseSlot(slot) {
    Promise.resolve()
      .then(() => slot?.session?.close?.())
      .catch(() => {});
  }

  pruneDeadIdleSlots() {
    const kept = [];
    for (const slot of this.slots) {
      if (!slot.busy && !this.isSlotAlive(slot)) {
        this.safeCloseSlot(slot);
        continue;
      }
      kept.push(slot);
    }
    this.slots = kept;
  }

  pickDecision(key) {
    this.pruneDeadIdleSlots();
    if (key && (this.openingKeys.has(key) || this.slots.some((slot) => slot.busy && slot.activeKey === key))) {
      return { kind: 'wait' };
    }
    if (key) {
      const affine = this.slots.find((slot) => !slot.busy && slot.boundKey === key);
      if (affine) return { kind: 'slot', slot: affine };
    }
    const unbound = this.slots.find((slot) => !slot.busy && !slot.boundKey);
    if (unbound) return { kind: 'slot', slot: unbound };
    if (this.slots.length + this.opening < this.maxTabs) {
      return { kind: 'create' };
    }
    const idle = this.slots
      .filter((slot) => !slot.busy)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    if (idle.length) return { kind: 'slot', slot: idle[0] };
    return { kind: 'wait' };
  }

  async createSlot(key) {
    if (key) this.openingKeys.add(key);
    try {
      const session = await this.withUiLock(() => this.openSession());
      const slot = {
        id: this.nextId++,
        session,
        busy: true,
        activeKey: key ?? null,
        boundKey: key ?? null,
        currentUrl: null,
        lastUsedAt: Date.now()
      };
      this.slots.push(slot);
      return slot;
    } finally {
      if (key) this.openingKeys.delete(key);
      this.opening = Math.max(0, this.opening - 1);
      this.pumpWaiters();
    }
  }

  acquire(key = null, { timeoutMs = 0, signal = null } = {}) {
    if (signal?.aborted) {
      return Promise.reject(new Error('TabPool acquire aborted'));
    }
    const decision = this.pickDecision(key);
    if (decision.kind === 'slot') {
      decision.slot.busy = true;
      decision.slot.activeKey = key ?? null;
      decision.slot.lastUsedAt = Date.now();
      return Promise.resolve(decision.slot);
    }
    if (decision.kind === 'create') {
      this.opening += 1;
      return this.createSlot(key);
    }
    return new Promise((resolve, reject) => {
      let timer = null;
      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      };
      const waiter = {
        key,
        resolve: (slot) => { cleanup(); resolve(slot); },
        reject: (err) => { cleanup(); reject(err); }
      };
      const cancelWith = (message) => {
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        waiter.reject(new Error(message));
      };
      const onAbort = signal ? () => cancelWith('TabPool acquire aborted') : null;
      if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true });
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => cancelWith(`TabPool acquire timed out after ${timeoutMs} ms`), timeoutMs);
      }
      this.waiters.push(waiter);
    });
  }

  release(slot, { boundKey, currentUrl, broken = false } = {}) {
    if (!slot) return;
    if (broken || !this.isSlotAlive(slot)) {
      this.slots = this.slots.filter((item) => item !== slot);
      this.safeCloseSlot(slot);
    } else {
      slot.busy = false;
      slot.activeKey = null;
      slot.lastUsedAt = Date.now();
      if (boundKey !== undefined) slot.boundKey = boundKey;
      if (currentUrl !== undefined) slot.currentUrl = currentUrl;
    }
    this.pumpWaiters();
  }

  pumpWaiters() {
    if (!this.waiters.length) return;
    let index = 0;
    while (index < this.waiters.length) {
      const waiter = this.waiters[index];
      const decision = this.pickDecision(waiter.key);
      if (decision.kind === 'slot') {
        this.waiters.splice(index, 1);
        decision.slot.busy = true;
        decision.slot.activeKey = waiter.key ?? null;
        decision.slot.lastUsedAt = Date.now();
        waiter.resolve(decision.slot);
        continue;
      }
      if (decision.kind === 'create') {
        this.waiters.splice(index, 1);
        this.opening += 1;
        this.createSlot(waiter.key).then(waiter.resolve, waiter.reject);
        continue;
      }
      index += 1;
    }
  }

  stats() {
    let active = 0;
    let busy = 0;
    for (const slot of this.slots) {
      if (!this.isSlotAlive(slot)) continue;
      active += 1;
      if (slot.busy) busy += 1;
    }
    return {
      max: this.maxTabs,
      active,
      busy,
      idle: Math.max(0, active - busy),
      opening: this.opening,
      waiting: this.waiters.length
    };
  }

  async closeAll() {
    const existing = this.slots.splice(0);
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(new Error('TabPool closed'));
    }
    await Promise.allSettled(existing.map((slot) => slot.session?.close?.()));
  }
}
