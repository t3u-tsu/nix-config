export class DurableObject {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}

export class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;

  constructor() {
    this.readyState = FakeWebSocket.OPEN;
    this.sent = [];
    this.closed = false;
    this.closeCode = null;
    this.closeReason = null;
    this.attachment = null;
    this.peer = null;
    this._onSend = null;
    this._onClose = null;
  }

  serializeAttachment(value) {
    this.attachment = value === undefined ? null : structuredClone(value);
  }

  deserializeAttachment() {
    return this.attachment === null ? null : structuredClone(this.attachment);
  }

  send(data) {
    if (this.readyState !== FakeWebSocket.OPEN) {
      throw new Error("WebSocket is not open");
    }
    const text = typeof data === "string" ? data : String(data);
    this.sent.push(text);
    if (this._onSend !== null) {
      this._onSend(text);
    }
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.closed = true;
    this.readyState = FakeWebSocket.CLOSED;
    this.closeCode = code;
    this.closeReason = reason;
    if (this._onClose !== null) {
      this._onClose(this, code, reason);
    }
  }
}

if (typeof globalThis.WebSocketPair === "undefined") {
  globalThis.WebSocketPair = class WebSocketPair {
    constructor() {
      const client = new FakeWebSocket();
      const server = new FakeWebSocket();
      client.peer = server;
      server.peer = client;
      this[0] = client;
      this[1] = server;
    }
  };
}

const NativeResponse = globalThis.Response;
if (!NativeResponse.__toriiWsPatched) {
  class WorkersResponse extends NativeResponse {
    constructor(body, init) {
      if (init && init.status === 101 && init.webSocket) {
        super(null, { status: 200 });
        Object.defineProperty(this, "status", { value: 101, configurable: true });
        Object.defineProperty(this, "webSocket", { value: init.webSocket, configurable: true });
        return;
      }
      super(body, init);
    }
  }
  WorkersResponse.__toriiWsPatched = true;
  globalThis.Response = WorkersResponse;
}
