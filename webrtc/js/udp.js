// Shared setup for Node peers and direct and multiplexed listeners.
import dgram from "node:dgram";

export function closeSocket(socket) {
  try { socket.close(); } catch { /* already closed or never bound */ }
}

// Bind failures must reach the caller. Once bound, asynchronous send errors
// are handled by the transports and must not bring down the process.
async function bind(family, port, address) {
  const socket = dgram.createSocket(family);
  try {
    await new Promise((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(port, address, () => {
        socket.off("error", reject);
        socket.on("error", () => {});
        resolve();
      });
    });
    return socket;
  } catch (err) {
    closeSocket(socket);
    throw err;
  }
}

export function bindPeerSocket(ipv6) {
  return bind(ipv6 ? "udp6" : "udp4", 0, ipv6 ? "::" : "0.0.0.0");
}

export async function bindBufferedSocket(family, port, address) {
  const socket = await bind(family, port, address);
  // Large SCTP bursts overflow default buffers. This is a best-effort hint.
  try {
    socket.setRecvBufferSize(4 * 1024 * 1024);
    socket.setSendBufferSize(4 * 1024 * 1024);
  } catch { /* operating system limits */ }
  return socket;
}
