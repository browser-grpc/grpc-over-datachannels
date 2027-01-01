// DataChannel endpoint: owns a DTLS connection and the SCTP
// association, exposes DCEP channels with an RTCDataChannel-shaped
// surface (send / message events) so the grpc-dc JS runtime can run on
// it unchanged. Mirrors webrtc/rust/src/endpoint.rs.

// Custom association factories predating setChunkMessages use the
// browser shim. The built-in WASM core handles this in Rust.
import { linkStatsSince } from "./link_stats_gen.js";
import { canChunkDataChannel, DcChunkReassembler, MAX_DC_CHUNK_PAYLOAD, splitDcMessage } from "../../js/src/chunking.js";
import {
  PPID_BINARY,
  PPID_BINARY_EMPTY,
  PPID_DCEP,
  PPID_STRING,
  PPID_STRING_EMPTY,
  decodeOpen,
  defaultParams,
  encodeAck,
  encodeOpen,
  isAck,
  sendOptionsOf,
} from "./dcep.js";
// The SCTP association is supplied by the caller
// (assocFactory): the shared Rust core via sctp_wasm.js.
// There is no JS SCTP stack anymore.
export const SCTP_PORT = 5000;

export class DataChannel {
  constructor(endpoint, stream, params) {
    this._endpoint = endpoint;
    this.id = stream;
    this.label = params.label ?? "";
    this.protocol = params.protocol ?? "";
    this.params = params;
    const policy = sendOptionsOf(params);
    this.ordered = !policy.unordered;
    this.maxRetransmits = policy.maxRetransmits;
    this.maxPacketLifeTime = policy.maxLifetimeMs;
    this.readyState = "open";
    this._onmessage = null;
    this.onclose = null;
    this._listeners = new Map();
    // Messages that arrive before any handler is registered are queued,
    // never dropped (matches native RTCDataChannel handler timing).
    this._pending = [];
    this._reasm = null;
    Object.defineProperty(this, "onmessage", {
      get: () => this._onmessage,
      set: (fn) => {
        this._onmessage = fn;
        this._flushPending();
      },
    });
  }

  _flushPending() {
    if (!this._onmessage && !(this._listeners.get("message") ?? []).length) return;
    const pending = this._pending.splice(0);
    for (const event of pending) this._deliver(event);
  }

  _deliver(event) {
    this._onmessage?.(event);
    for (const fn of [...(this._listeners.get("message") ?? [])]) fn(event);
  }

  /** RTCDataChannel-shaped send: string or binary (Uint8Array/Buffer). */
  send(data) {
    if (this.readyState !== "open") throw new Error("data channel is closed or closing");
    if (typeof data === "string") {
      this._endpoint._sendData(this, Buffer.from(data, "utf8"), true);
    } else {
      this._endpoint._sendData(this, Buffer.from(data), false);
    }
  }

  // Signal an SCTP stream reset to the peer (RFC 8831 §6.4);
  // readyState is "closing" until both directions complete,
  // then "closed" and onclose fires via _emitClose.
  close() {
    if (this.readyState !== "open") return;
    this.readyState = "closing";
    this._endpoint._closeChannel(this);
  }

  _emitClose() {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onclose?.({});
    for (const fn of [...(this._listeners.get("close") ?? [])]) fn({});
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
    if (type === "message") this._flushPending();
  }

  removeEventListener(type, fn) {
    const list = this._listeners.get(type) ?? [];
    this._listeners.set(type, list.filter((f) => f !== fn));
  }

  _emitMessage(data, isText) {
    const event = { data: isText ? data.toString("utf8") : data };
    if (!this._onmessage && !(this._listeners.get("message") ?? []).length) {
      this._pending.push(event);
      return;
    }
    this._deliver(event);
  }
}

export class DcEndpoint {
  #chunking = false;
  #shim = false;

  get chunkMessages() { return this.#chunking; }

  set chunkMessages(enabled) {
    if (this.#chunking === !!enabled) return;
    this.assoc.setChunkMessages?.(!!enabled);
    this.#chunking = !!enabled;
    this.#shim = this.#chunking && !this.assoc.setChunkMessages;
    for (const channel of this.channels.values()) channel._reasm = null;
  }

  /**
   * @param dtls an established DtlsConnection
   * @param role "client" (DTLS client: opens even streams, sends INIT)
   *             or "server" (DTLS server: odd streams)
   */
  constructor(dtls, role, { localPort = SCTP_PORT, chunkMessages = false, assocFactory = null } = {}) {
    this.dtls = dtls;
    this.role = role;
    // assocFactory(role, localPort) supplies the SCTP
    // association (the shared Rust core via sctp_wasm.js).
    if (!assocFactory) throw new Error("DcEndpoint requires an assocFactory (Rust SCTP core)");
    this.assoc = assocFactory(role, localPort);
    this.channels = new Map();
    this.chunkMessages = chunkMessages;
    this.nextStream = role === "client" ? 0 : 1;
    // Channels opened by the peer before a handler is registered
    // are queued and delivered on assignment, never dropped
    // (matches native RTCPeerConnection ondatachannel timing:
    // the event cannot fire before the current task yields).
    this._onchannel = null;
    this._pendingChannels = [];
    Object.defineProperty(this, "onchannel", {
      get: () => this._onchannel,
      set: (fn) => {
        this._onchannel = fn;
        if (fn) {
          const pending = this._pendingChannels.splice(0);
          for (const channel of pending) fn(channel);
        }
      },
    });
    this._startMs = Date.now();
    this._closed = false;
    if (role === "client") {
      const init = this.assoc.connect(this._now());
      this.dtls.sendApp(init).catch(() => {});
    }
    this._pumpTask = this._pump().finally(() => this._finish());
  }

  _now() {
    return Date.now() - this._startMs;
  }

  openChannel(params = {}) {
    if (this._closed) throw new Error("endpoint closed");
    const full = { ...defaultParams(), ...params };
    const stream = this.nextStream;
    this.nextStream += 2;
    const channel = new DataChannel(this, stream, full);
    this.channels.set(stream, channel);
    const packets = this.assoc.sendData(stream, PPID_DCEP, encodeOpen(full), {}, this._now());
    this._sendPackets(packets);
    return channel;
  }

  _sendPackets(packets) {
    for (const p of packets) {
      this.dtls.sendApp(p).catch(() => {});
    }
  }

  _sendData(channel, data, isText) {
    if (this.#shim && !isText && data.length > MAX_DC_CHUNK_PAYLOAD && canChunkDataChannel(channel)) {
      // Chunks themselves are at most MAX+2 bytes; send them
      // through the raw path so they are not re-split.
      for (const chunk of splitDcMessage(data)) this._sendDataRaw(channel, Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      return;
    }
    this._sendDataRaw(channel, data, isText);
  }

  _sendDataRaw(channel, data, isText = false) {
    const ppid = isText
      ? data.length === 0
        ? PPID_STRING_EMPTY
        : PPID_STRING
      : data.length === 0
        ? PPID_BINARY_EMPTY
        : PPID_BINARY;
    const packets = this.assoc.sendData(
      channel.id,
      ppid,
      data,
      sendOptionsOf(channel.params),
      this._now(),
    );
    this._sendPackets(packets);
  }

  _closeChannel(channel) {
    // Keep the channel registered until the reset completes so
    // in-flight messages still deliver; _onSctpEvent removes it.
    this._sendPackets(this.assoc.closeStream(channel.id));
  }

  async _pump() {
    while (!this._closed) {
      let packet = null;
      try {
        packet = await this.dtls.recvAppTimeout(10);
      } catch {
        break;
      }
      // Drain any backlog without waiting: a paced sender can
      // have many records queued in the socket, and processing
      // one per 10ms wakeup lets the kernel buffer overflow
      // (tail drops then cost a full RTO to recover).
      while (!this._closed && packet !== null) {
        const { packets, events } = this.assoc.handlePacket(packet, this._now());
        this._sendPackets(packets);
        for (const event of events) this._onSctpEvent(event);
        if (this._closed) return;
        try {
          packet = await this.dtls.recvAppTimeout(0);
        } catch {
          return;
        }
      }
      if (this._closed) return;
      const tick = this.assoc.tick(this._now());
      this._sendPackets(tick.packets);
      for (const event of tick.events) this._onSctpEvent(event);
    }
  }

  _onSctpEvent(event) {
    if (this._closed) return;
    if (event.type === "closed") {
      this._finish();
      return;
    }
    if (event.type === "stream-reset") {
      const channel = this.channels.get(event.stream);
      this.channels.delete(event.stream);
      this._pendingChannels = this._pendingChannels.filter((ch) => ch !== channel);
      channel?._emitClose();
      return;
    }
    if (event.type !== "data") return;
    const { stream, ppid, payload } = event;
    if (this.#shim && (ppid === PPID_BINARY || ppid === PPID_BINARY_EMPTY)) {
      const channel = this.channels.get(stream);
      if (channel && canChunkDataChannel(channel)) {
        const whole = (channel._reasm ??= new DcChunkReassembler()).push(payload);
        if (whole === null) return;
        channel._emitMessage(Buffer.from(whole.buffer, whole.byteOffset, whole.byteLength), false);
        return;
      }
    }
    if (ppid === PPID_DCEP) {
      if (isAck(payload)) return;
      const params = decodeOpen(payload);
      if (!params) return;
      const channel = new DataChannel(this, stream, params);
      this.channels.set(stream, channel);
      const packets = this.assoc.sendData(stream, PPID_DCEP, encodeAck(), {}, this._now());
      this._sendPackets(packets);
      if (this._onchannel) this._onchannel(channel);
      else this._pendingChannels.push(channel);
      return;
    }
    const channel = this.channels.get(stream);
    if (!channel) return;
    const isText = ppid === PPID_STRING || ppid === PPID_STRING_EMPTY;
    channel._reasm = null;
    channel._emitMessage(payload, isText);
  }

  /** SCTP association counter snapshot (loss instrumentation). */
  stats() {
    return this.assoc.stats();
  }

  /** Unified LinkStats snapshot: SCTP leg filled, TCP/HTTP2 legs null on a plain DataChannel. */
  linkStats(baseline) {
    const current = { sctp: this.stats(), tcp: null, http2: null };
    return baseline ? linkStatsSince(current, baseline) : current;
  }

  _finish() {
    if (this._closed) return;
    this._closed = true;
    const channels = [...this.channels.values()];
    this.channels.clear();
    this._pendingChannels.length = 0;
    for (const channel of channels) channel._emitClose();
  }

  async close() {
    if (this._closed) return;
    try {
      this._sendPackets(this.assoc.close(this._now()));
    } finally {
      this._finish();
    }
  }
}
