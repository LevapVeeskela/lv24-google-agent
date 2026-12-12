export class CdpClient {
  constructor(wsUrl, WebSocketImpl = WebSocket) {
    this.ws = new WebSocketImpl(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.closed = false;
    const rejectAll = (reason) => {
      if (this.closed) return;
      this.closed = true;
      const error = new Error(reason);
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
    };
    this.ws.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!message.id || !this.pending.has(message.id)) return;
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
      else pending.resolve(message.result);
    };
    this.ws.onclose = () => rejectAll('CDP connection closed');
    this.ws.onerror = () => rejectAll('CDP WebSocket error');
  }

  isOpen() {
    if (this.closed) return false;
    const openState = this.ws.OPEN ?? 1;
    return this.ws.readyState === openState;
  }

  ready() {
    return new Promise((resolve, reject) => {
      if (this.isOpen()) {
        resolve();
        return;
      }
      const prevError = this.ws.onerror;
      this.ws.onopen = resolve;
      this.ws.onerror = (err) => {
        prevError?.(err);
        reject(err instanceof Error ? err : new Error('CDP WebSocket failed to open'));
      };
    });
  }

  call(method, params = {}) {
    if (!this.isOpen()) {
      return Promise.reject(new Error('CDP WebSocket is not open'));
    }
    const id = ++this.seq;
    try {
      this.ws.send(JSON.stringify({ id, method, params }));
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  close() {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

export async function waitForHttp(url, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return response.json();
    } catch {
      // keep waiting
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

export async function createTarget(port, url) {
  const response = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT'
  });
  if (!response.ok) throw new Error(`Could not create CDP target: HTTP ${response.status}`);
  return response.json();
}
