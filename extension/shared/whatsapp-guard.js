// WhatsApp Web read-receipt blocking.
//
// WhatsApp Web sends receipts inside Noise-encrypted binary stanzas over its
// WebSocket, so there is no plaintext marker to match and a frame cannot
// simply be dropped: the Noise transport counter increments per message and
// the server rejects later frames if one goes missing.
//
// This guard therefore:
//   1. Captures the Noise write key when WhatsApp imports it via
//      crypto.subtle.importKey (raw AES-GCM, encrypt-only).
//   2. Decrypts outgoing frames only to inspect the top-level stanza tag
//      and its type attribute. Non-receipt frames are sent byte-identical.
//   3. For a read receipt, rewrites the stanza tag from "receipt" to "iq"
//      in the plaintext and re-encrypts with the same counter, so the frame
//      still reaches the server and the counter stays in sync, but no read
//      receipt is registered.
//   4. Fails open on any error: the original frame is sent untouched.
//
// Only the outgoing write key is captured. Incoming traffic is never read.
(function () {
  "use strict";

  if (window.__igav_whatsapp_guard) {
    return;
  }

  // WhatsApp binary stanza token dictionary indices (protocol constants).
  const TOKEN = {
    iq: 25,
    receipt: 7,
    type: 4,
    read: 42,
    played: 202,
  };
  // "read-self" is a double-byte token: dictionary 0, index 0.
  const READ_SELF = { dict: 0, index: 0 };

  const TAG = {
    listEmpty: 0,
    dictionary0: 236,
    dictionary3: 239,
    interopJid: 245,
    fbJid: 246,
    adJid: 247,
    list8: 248,
    list16: 249,
    jidPair: 250,
    hex8: 251,
    binary8: 252,
    binary20: 253,
    binary32: 254,
    nibble8: 255,
  };

  const MAX_COUNTER_SEARCH = 8;
  const MAX_SEARCH_FRAME_BYTES = 65536;

  // Newest write key first. Two entries cover a reconnect where the old
  // socket is still draining while the new one starts.
  const keyring = [];

  const subtle = () =>
    typeof crypto !== "undefined" && crypto.subtle ? crypto.subtle : null;

  const keyByteLength = (keyData) => {
    if (!keyData) return 0;
    if (typeof keyData.byteLength === "number") return keyData.byteLength;
    return 0;
  };

  const isNoiseWriteKeyImport = (format, keyData, algorithm, extractable, keyUsages) => {
    const algorithmName =
      typeof algorithm === "string" ? algorithm : algorithm && algorithm.name;
    return (
      format === "raw" &&
      algorithmName === "AES-GCM" &&
      keyByteLength(keyData) === 32 &&
      extractable === false &&
      Array.isArray(keyUsages) &&
      keyUsages.length === 1 &&
      keyUsages[0] === "encrypt"
    );
  };

  const installImportKeyHook = () => {
    const cryptoSubtle = subtle();
    if (!cryptoSubtle || typeof cryptoSubtle.importKey !== "function") return;
    const originalImportKey = cryptoSubtle.importKey;
    try {
      cryptoSubtle.importKey = async function (
        format,
        keyData,
        algorithm,
        extractable,
        keyUsages
      ) {
        const result = await originalImportKey.apply(this, arguments);
        try {
          if (isNoiseWriteKeyImport(format, keyData, algorithm, extractable, keyUsages)) {
            const copy = await originalImportKey.call(
              cryptoSubtle,
              "raw",
              keyData,
              "AES-GCM",
              false,
              ["encrypt", "decrypt"]
            );
            keyring.unshift({ key: copy, counter: 0 });
            if (keyring.length > 2) keyring.pop();
          }
        } catch (_e) {
          // Key capture is best effort; blocking simply stays inactive.
        }
        return result;
      };
    } catch (_e) {
      // importKey is not writable in this browser; stay inactive.
    }
  };

  const counterToIv = (counter) => {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setUint32(8, counter);
    return iv;
  };

  const tryDecrypt = async (entry, frame, counter) => {
    try {
      const plaintext = await subtle().decrypt(
        { name: "AES-GCM", iv: counterToIv(counter) },
        entry.key,
        frame
      );
      return new Uint8Array(plaintext);
    } catch (_e) {
      return null;
    }
  };

  // Decrypt a frame with whichever captured key and counter fits. On success
  // the entry counter advances past this frame, whether or not the frame is
  // later modified, because the server counter advances either way.
  const decryptFrame = async (frame) => {
    for (const entry of keyring) {
      const plaintext = await tryDecrypt(entry, frame, entry.counter);
      if (plaintext) {
        const counter = entry.counter;
        entry.counter = counter + 1;
        return { entry, counter, plaintext };
      }
    }
    // Counter drift happens if frames were sent while disabled, before the
    // key was captured, or on a socket we did not track. Search a small
    // window ahead on small frames to resync; receipts are small.
    if (frame.byteLength <= MAX_SEARCH_FRAME_BYTES) {
      for (const entry of keyring) {
        for (let ahead = 1; ahead <= MAX_COUNTER_SEARCH; ahead += 1) {
          const counter = entry.counter + ahead;
          const plaintext = await tryDecrypt(entry, frame, counter);
          if (plaintext) {
            entry.counter = counter + 1;
            return { entry, counter, plaintext };
          }
        }
      }
    }
    return null;
  };

  const inflate = async (bytes) => {
    if (typeof DecompressionStream === "undefined") return null;
    try {
      const stream = new Blob([bytes])
        .stream()
        .pipeThrough(new DecompressionStream("deflate"));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (_e) {
      return null;
    }
  };

  // Minimal stanza header reader. It only resolves the strings needed to
  // recognize a read receipt; every other value is skipped by length.
  const readString = (bytes, offset) => {
    if (offset >= bytes.length) return null;
    const tag = bytes[offset];
    if (tag === TAG.listEmpty) {
      return { descriptor: { kind: "empty" }, next: offset + 1 };
    }
    if (tag >= 1 && tag < TAG.dictionary0) {
      return { descriptor: { kind: "token", index: tag }, next: offset + 1 };
    }
    if (tag >= TAG.dictionary0 && tag <= TAG.dictionary3) {
      if (offset + 1 >= bytes.length) return null;
      return {
        descriptor: { kind: "dict", dict: tag - TAG.dictionary0, index: bytes[offset + 1] },
        next: offset + 2,
      };
    }
    if (tag === TAG.binary8 || tag === TAG.binary20 || tag === TAG.binary32) {
      let length;
      let headerLength;
      if (tag === TAG.binary8) {
        if (offset + 1 >= bytes.length) return null;
        length = bytes[offset + 1];
        headerLength = 2;
      } else if (tag === TAG.binary20) {
        if (offset + 3 >= bytes.length) return null;
        length =
          ((bytes[offset + 1] & 0x0f) << 16) |
          (bytes[offset + 2] << 8) |
          bytes[offset + 3];
        headerLength = 4;
      } else {
        if (offset + 4 >= bytes.length) return null;
        length =
          bytes[offset + 1] * 0x1000000 +
          (bytes[offset + 2] << 16) +
          (bytes[offset + 3] << 8) +
          bytes[offset + 4];
        headerLength = 5;
      }
      const start = offset + headerLength;
      if (start + length > bytes.length) return null;
      let value = null;
      if (length <= 64) {
        value = new TextDecoder("utf-8", { fatal: false }).decode(
          bytes.subarray(start, start + length)
        );
      }
      return {
        descriptor: { kind: "literal", value },
        next: start + length,
      };
    }
    if (tag === TAG.nibble8 || tag === TAG.hex8) {
      if (offset + 1 >= bytes.length) return null;
      const packedLength = bytes[offset + 1] & 127;
      const next = offset + 2 + packedLength;
      if (next > bytes.length) return null;
      return { descriptor: { kind: "packed" }, next };
    }
    if (tag === TAG.jidPair) {
      const user = readString(bytes, offset + 1);
      if (!user) return null;
      const server = readString(bytes, user.next);
      if (!server) return null;
      return { descriptor: { kind: "jid" }, next: server.next };
    }
    if (tag === TAG.adJid) {
      // agent byte, device byte, then the user string.
      const user = readString(bytes, offset + 3);
      if (!user) return null;
      return { descriptor: { kind: "jid" }, next: user.next };
    }
    if (tag === TAG.fbJid || tag === TAG.interopJid) {
      // user string, device (2 bytes, plus integrator 2 bytes for interop),
      // then the server string.
      const user = readString(bytes, offset + 1);
      if (!user) return null;
      const serverOffset = user.next + (tag === TAG.interopJid ? 4 : 2);
      const server = readString(bytes, serverOffset);
      if (!server) return null;
      return { descriptor: { kind: "jid" }, next: server.next };
    }
    return null;
  };

  const parseNodeHeader = (bytes) => {
    if (!bytes || bytes.length === 0) return null;
    let offset = 0;
    let listSize;
    const first = bytes[offset];
    if (first === TAG.list8) {
      if (bytes.length < 2) return null;
      listSize = bytes[1];
      offset = 2;
    } else if (first === TAG.list16) {
      if (bytes.length < 3) return null;
      listSize = (bytes[1] << 8) | bytes[2];
      offset = 3;
    } else {
      listSize = first;
      offset = 1;
    }
    if (listSize === 0) return null;

    const tagStart = offset;
    const tag = readString(bytes, offset);
    if (!tag) return null;
    offset = tag.next;

    // listSize counts the tag, two entries per attribute, and one content
    // entry when present.
    const attributeCount = Math.floor((listSize - 1) / 2);
    let typeDescriptor = null;
    for (let i = 0; i < attributeCount; i += 1) {
      const key = readString(bytes, offset);
      if (!key) return null;
      offset = key.next;
      const value = readString(bytes, offset);
      if (!value) return null;
      offset = value.next;
      const isTypeKey =
        (key.descriptor.kind === "token" && key.descriptor.index === TOKEN.type) ||
        (key.descriptor.kind === "literal" && key.descriptor.value === "type");
      if (isTypeKey) {
        typeDescriptor = value.descriptor;
      }
    }

    return {
      tag: tag.descriptor,
      tagStart,
      tagEnd: tag.next,
      type: typeDescriptor,
    };
  };

  const isToken = (descriptor, index) =>
    Boolean(descriptor) && descriptor.kind === "token" && descriptor.index === index;

  const isLiteral = (descriptor, value) =>
    Boolean(descriptor) && descriptor.kind === "literal" && descriptor.value === value;

  const isReadType = (descriptor) =>
    isToken(descriptor, TOKEN.read) ||
    isToken(descriptor, TOKEN.played) ||
    isLiteral(descriptor, "read") ||
    isLiteral(descriptor, "read-self") ||
    isLiteral(descriptor, "played") ||
    Boolean(
      descriptor &&
        descriptor.kind === "dict" &&
        descriptor.dict === READ_SELF.dict &&
        descriptor.index === READ_SELF.index
    );

  const isBlockedReceipt = (header) => {
    if (!header) return false;
    if (isToken(header.tag, TOKEN.read) || isLiteral(header.tag, "read")) {
      return true;
    }
    const isReceipt =
      isToken(header.tag, TOKEN.receipt) || isLiteral(header.tag, "receipt");
    return isReceipt && isReadType(header.type);
  };

  const patchTagToIq = (body, header) => {
    if (header.tag.kind === "token") {
      const patched = new Uint8Array(body);
      patched[header.tagStart] = TOKEN.iq;
      return patched;
    }
    const patched = new Uint8Array(body.length - (header.tagEnd - header.tagStart) + 1);
    patched.set(body.subarray(0, header.tagStart), 0);
    patched[header.tagStart] = TOKEN.iq;
    patched.set(body.subarray(header.tagEnd), header.tagStart + 1);
    return patched;
  };

  const toBytes = (data) => {
    if (typeof data === "string") return null;
    // Tag check instead of instanceof so cross-realm buffers still match.
    if (Object.prototype.toString.call(data) === "[object ArrayBuffer]") {
      return new Uint8Array(data);
    }
    if (ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    return null;
  };

  const processPayload = async (data, hooks) => {
    if (!hooks.isEnabled() || keyring.length === 0) return data;
    const bytes = toBytes(data);
    if (!bytes || bytes.length < 3) return data;

    const outputFrames = [];
    let changed = false;
    let offset = 0;
    while (offset + 3 <= bytes.length) {
      const frameLength =
        (bytes[offset] << 16) | (bytes[offset + 1] << 8) | bytes[offset + 2];
      const frameStart = offset + 3;
      const frameEnd = frameStart + frameLength;
      if (frameLength === 0 || frameEnd > bytes.length) {
        // Handshake intro or malformed tail: pass the rest through as-is.
        outputFrames.push(bytes.subarray(offset));
        offset = bytes.length;
        break;
      }

      const frame = bytes.subarray(frameStart, frameEnd);
      const decrypted = await decryptFrame(frame);
      if (!decrypted) {
        outputFrames.push(bytes.subarray(offset, frameEnd));
        offset = frameEnd;
        continue;
      }

      const { entry, counter, plaintext } = decrypted;
      const flags = plaintext[0];
      let body = plaintext.subarray(1);
      if (flags & 2) {
        body = await inflate(body);
        if (!body) {
          outputFrames.push(bytes.subarray(offset, frameEnd));
          offset = frameEnd;
          continue;
        }
      }

      const header = parseNodeHeader(body);
      if (!isBlockedReceipt(header)) {
        outputFrames.push(bytes.subarray(offset, frameEnd));
        offset = frameEnd;
        continue;
      }

      const patchedBody = patchTagToIq(body, header);
      const newPlaintext = new Uint8Array(patchedBody.length + 1);
      newPlaintext[0] = 0;
      newPlaintext.set(patchedBody, 1);
      const newCiphertext = new Uint8Array(
        await subtle().encrypt(
          { name: "AES-GCM", iv: counterToIv(counter) },
          entry.key,
          newPlaintext
        )
      );
      const headerBytes = new Uint8Array(3);
      headerBytes[0] = (newCiphertext.length >> 16) & 0xff;
      headerBytes[1] = (newCiphertext.length >> 8) & 0xff;
      headerBytes[2] = newCiphertext.length & 0xff;
      outputFrames.push(headerBytes, newCiphertext);
      changed = true;
      hooks.notifyBlocked();
      if (hooks.log) hooks.log("Blocked WhatsApp read receipt frame");
      offset = frameEnd;
    }
    if (offset < bytes.length) {
      outputFrames.push(bytes.subarray(offset));
    }
    if (!changed) return data;

    const totalLength = outputFrames.reduce((sum, part) => sum + part.length, 0);
    const output = new Uint8Array(totalLength);
    let writeOffset = 0;
    for (const part of outputFrames) {
      output.set(part, writeOffset);
      writeOffset += part.length;
    }
    return output.buffer;
  };

  const install = (hooks) => {
    installImportKeyHook();

    const OriginalWebSocket = window.WebSocket;
    if (!OriginalWebSocket) return false;

    const WrappedWebSocket = function (...args) {
      const socket = new OriginalWebSocket(...args);
      const originalSend = socket.send;
      let queue = Promise.resolve();
      try {
        socket.send = function (data) {
          // Every send goes through the same queue so wire order always
          // matches counter order, including frames we pass through.
          queue = queue.then(async () => {
            let outgoing = data;
            try {
              outgoing = await processPayload(data, hooks);
            } catch (_e) {
              outgoing = data;
            }
            try {
              originalSend.call(socket, outgoing);
            } catch (_e) {
              // Socket closed while queued; the frame is discarded, which
              // matches native send behavior on a closing socket.
            }
          });
        };
      } catch (_e) {
        // Leave the native send in place.
      }
      return socket;
    };

    try {
      Object.setPrototypeOf(WrappedWebSocket, OriginalWebSocket);
      WrappedWebSocket.prototype = OriginalWebSocket.prototype;
      ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach((key) => {
        Object.defineProperty(WrappedWebSocket, key, {
          value: OriginalWebSocket[key],
          enumerable: true,
        });
      });
      window.WebSocket = WrappedWebSocket;
      return true;
    } catch (_e) {
      return false;
    }
  };

  window.__igav_whatsapp_guard = { install };
})();
