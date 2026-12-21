import net from "node:net";

/** Message channel over the gateway's u32-prefixed TCP. */
export function tcpFrameChannel(port) {
  const socket = net.connect(port, "127.0.0.1");
  let buf = Buffer.alloc(0);
  let onMessage = null;
  let onClose = null;
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 4) return;
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) return;
      const frame = new Uint8Array(buf.subarray(4, 4 + len));
      buf = buf.subarray(4 + len);
      onMessage?.(frame);
    }
  });
  socket.on("close", () => onClose?.());
  return {
    send(bytes) {
      const prefix = Buffer.alloc(4);
      prefix.writeUInt32BE(bytes.length, 0);
      socket.write(Buffer.concat([prefix, Buffer.from(bytes)]));
    },
    onMessage(cb) {
      onMessage = cb;
    },
    onClose(cb) {
      onClose = cb;
    },
    close() {
      socket.end();
    },
  };
}
