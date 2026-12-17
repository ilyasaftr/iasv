// TikTok Web DM read receipts travel over the Frontier WebSocket
// (wss://im-ws-*.tiktok.com/ws/v2) as binary protobuf frames. Opening a
// conversation sends a Frame whose payload is an IM request with
// MarkConversationReadRequestBody in field 604. Dropping that frame stops
// the read receipt; every other frame passes through untouched.
(function () {
  "use strict";

  if (window.__igav_tiktok_guard) {
    return;
  }

  const readVarint = (bytes, offset) => {
    let value = 0n;
    let shift = 0n;
    let pos = offset;
    while (pos < bytes.length && pos - offset < 10) {
      const byte = bytes[pos];
      pos += 1;
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return { value, next: pos };
      }
      shift += 7n;
    }
    return null;
  };

  // Minimal protobuf field walker: returns a map of field number to the
  // list of length-delimited payloads, or null when the bytes do not parse.
  const parseFields = (bytes) => {
    const fields = new Map();
    let pos = 0;
    while (pos < bytes.length) {
      const tag = readVarint(bytes, pos);
      if (!tag) return null;
      pos = tag.next;
      const fieldNumber = Number(tag.value >> 3n);
      const wireType = Number(tag.value & 7n);
      if (fieldNumber <= 0) return null;
      if (wireType === 0) {
        const skipped = readVarint(bytes, pos);
        if (!skipped) return null;
        pos = skipped.next;
      } else if (wireType === 2) {
        const length = readVarint(bytes, pos);
        if (!length) return null;
        pos = length.next;
        const size = Number(length.value);
        if (size < 0 || pos + size > bytes.length) return null;
        const payload = bytes.subarray(pos, pos + size);
        if (!fields.has(fieldNumber)) fields.set(fieldNumber, []);
        fields.get(fieldNumber).push(payload);
        pos += size;
      } else if (wireType === 1) {
        pos += 8;
        if (pos > bytes.length) return null;
      } else if (wireType === 5) {
        pos += 4;
        if (pos > bytes.length) return null;
      } else {
        return null;
      }
    }
    return pos === bytes.length ? fields : null;
  };

  const decodeText = (bytes) => {
    try {
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    } catch (_e) {
      return "";
    }
  };

  // Frame {7 payload_type, 8 payload}; payload is an IM request
  // {8 body}; body field 604 is MarkConversationReadRequestBody.
  const isMarkReadFrame = (bytes) => {
    try {
      const frame = parseFields(bytes);
      if (!frame) return false;
      const payloadTypes = frame.get(7) || [];
      if (!payloadTypes.some((value) => decodeText(value) === "pb")) {
        return false;
      }
      for (const payload of frame.get(8) || []) {
        const request = parseFields(payload);
        if (!request) continue;
        for (const body of request.get(8) || []) {
          const bodyFields = parseFields(body);
          if (bodyFields && bodyFields.has(604)) {
            return true;
          }
        }
      }
      return false;
    } catch (_e) {
      return false;
    }
  };

  const toBytes = (data) => {
    if (!data) return null;
    if (Object.prototype.toString.call(data) === "[object ArrayBuffer]") {
      return new Uint8Array(data);
    }
    if (ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    return null;
  };

  const isFrontierSocket = (url) => {
    try {
      const parsed = new URL(String(url));
      return (
        /(^|\.)tiktok\.com$/i.test(parsed.hostname) &&
        parsed.hostname.startsWith("im-ws") &&
        parsed.pathname.startsWith("/ws/")
      );
    } catch (_e) {
      return false;
    }
  };

  const install = ({ isEnabled, notifyBlocked, log }) => {
    if (!window.WebSocket) return false;
    const OriginalWebSocket = window.WebSocket;
    const originalSend = OriginalWebSocket.prototype.send;

    OriginalWebSocket.prototype.send = function (data) {
      try {
        if (isEnabled() && isFrontierSocket(this.url)) {
          const bytes = toBytes(data);
          if (bytes) {
            if (isMarkReadFrame(bytes)) {
              log("Blocked TikTok DM read receipt frame");
              notifyBlocked();
              return;
            }
          } else if (typeof Blob !== "undefined" && data instanceof Blob) {
            // Blob payloads need an async read before the decision; the
            // frame is held until then and only sent if it is not a
            // mark-read frame.
            const socket = this;
            data
              .arrayBuffer()
              .then((buffer) => {
                if (isEnabled() && isMarkReadFrame(new Uint8Array(buffer))) {
                  log("Blocked TikTok DM read receipt frame");
                  notifyBlocked();
                  return;
                }
                if (socket.readyState === OriginalWebSocket.OPEN) {
                  originalSend.call(socket, data);
                }
              })
              .catch(() => {
                if (socket.readyState === OriginalWebSocket.OPEN) {
                  originalSend.call(socket, data);
                }
              });
            return;
          }
        }
      } catch (e) {
        log("Error in TikTok WebSocket override:", e);
      }
      return originalSend.apply(this, arguments);
    };

    return true;
  };

  window.__igav_tiktok_guard = { install, isMarkReadFrame };
})();
