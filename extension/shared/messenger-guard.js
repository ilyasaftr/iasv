// Messenger read receipts are Lightspeed tasks, not a single GraphQL
// mutation. Marking a thread read enqueues a task with label "21"
// (ThreadMarkRead, carrying last_read_watermark_ts) or label "6"
// (last_seen_time_ms), and that task batch can reach the server over the
// MQTT WebSocket, through a worker bridge, or over HTTP. This guard strips
// those tasks from every one of those paths while leaving message sends
// and delivery acknowledgements untouched, including sends bundled in the
// same batch as a mark-read task.
(function () {
  "use strict";

  if (window.__igav_messenger_guard) {
    return;
  }

  const DROP = Symbol("igav-drop");
  const MAX_DEPTH = 12;

  const normalizeKey = (key) =>
    String(key).toLowerCase().replace(/[^a-z0-9]/g, "");

  const fieldMap = (obj) => {
    const map = {};
    for (const key of Object.keys(obj)) {
      map[normalizeKey(key)] = obj[key];
    }
    return map;
  };

  const tryParseJson = (value) => {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
    try {
      return JSON.parse(trimmed);
    } catch (_e) {
      return null;
    }
  };

  const hasThreadTarget = (fields) =>
    fields.threadid !== undefined ||
    fields.threadkey !== undefined ||
    fields.parentthreadkey !== undefined ||
    fields.threadfbid !== undefined ||
    fields.igid !== undefined;

  // A dedicated mark-read task/command. Message-send tasks (label 46 and
  // friends) never match: they carry no read watermark as their payload.
  const isMarkReadTask = (obj) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
    const fields = fieldMap(obj);
    const payload = tryParseJson(fields.payload);
    const payloadFields = payload ? fieldMap(payload) : fields;
    const label = fields.label !== undefined ? String(fields.label).trim() : "";

    if (label === "21") {
      return (
        (payloadFields.lastreadwatermarkts !== undefined ||
          payloadFields.readwatermarkts !== undefined) &&
        (hasThreadTarget(payloadFields) || hasThreadTarget(fields))
      );
    }
    if (label === "6") {
      return (
        payloadFields.lastseentimems !== undefined &&
        payloadFields.parentthreadkey !== undefined
      );
    }

    // E2EE (MAW) receipt commands crossing the worker bridge.
    const identity = normalizeKey(
      fields.operation || fields.command || fields.action || fields.type || ""
    );
    const receiptType = String(
      payloadFields.receipttype || payloadFields.type || fields.receipttype || ""
    ).toLowerCase();
    if (
      (identity === "sendreceipt" ||
        identity === "receipt" ||
        identity === "mawsendreceipt" ||
        identity === "markthreadasread" ||
        identity === "mawmarkthreadasread") &&
      (receiptType === "read" ||
        receiptType === "read-self" ||
        identity.includes("markthreadasread"))
    ) {
      return true;
    }
    return false;
  };

  // Returns { value, changed } where value may be DROP when the whole
  // structure was a mark-read task or a batch left empty by stripping.
  const sanitize = (value, depth) => {
    if (depth > MAX_DEPTH || value === null || typeof value !== "object") {
      if (typeof value === "string" && depth <= MAX_DEPTH) {
        const parsed = tryParseJson(value);
        if (parsed && typeof parsed === "object") {
          const inner = sanitize(parsed, depth + 1);
          if (inner.value === DROP) return { value: DROP, changed: true };
          if (inner.changed) {
            return { value: JSON.stringify(inner.value), changed: true };
          }
        }
      }
      return { value, changed: false };
    }

    if (Array.isArray(value)) {
      let changed = false;
      const out = [];
      for (const item of value) {
        const result = sanitize(item, depth + 1);
        if (result.value === DROP) {
          changed = true;
          continue;
        }
        changed = changed || result.changed;
        out.push(result.value);
      }
      return { value: out, changed };
    }

    if (isMarkReadTask(value)) {
      return { value: DROP, changed: true };
    }

    let changed = false;
    const out = {};
    for (const key of Object.keys(value)) {
      const result = sanitize(value[key], depth + 1);
      if (result.value === DROP) {
        changed = true;
        // A task list emptied by stripping means the batch has nothing
        // left to send; drop the whole envelope.
        if (normalizeKey(key) === "tasks" || normalizeKey(key) === "payload") {
          return { value: DROP, changed: true };
        }
        continue;
      }
      changed = changed || result.changed;
      out[key] = result.value;
    }
    // An envelope whose tasks array is now empty carries nothing.
    const tasksKey = Object.keys(out).find(
      (key) => normalizeKey(key) === "tasks"
    );
    if (tasksKey && Array.isArray(out[tasksKey]) && out[tasksKey].length === 0 && changed) {
      return { value: DROP, changed: true };
    }
    return { value: changed ? out : value, changed };
  };

  // --- MQTT framing (PUBLISH packets carrying the LS request JSON) ---

  const decodeRemainingLength = (bytes, offset) => {
    let multiplier = 1;
    let value = 0;
    let pos = offset;
    while (pos < bytes.length && pos - offset < 4) {
      const byte = bytes[pos];
      pos += 1;
      value += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) return { value, next: pos };
      multiplier *= 128;
    }
    return null;
  };

  const encodeRemainingLength = (value) => {
    const out = [];
    let rest = value;
    do {
      let byte = rest % 128;
      rest = Math.floor(rest / 128);
      if (rest > 0) byte |= 0x80;
      out.push(byte);
    } while (rest > 0);
    return out;
  };

  // Returns null to pass the frame through untouched, DROP to drop it, or
  // the re-encoded frame bytes with mark-read tasks stripped.
  const sanitizeMqttFrame = (bytes) => {
    if (bytes.length < 2) return null;
    const packetType = bytes[0] >> 4;
    if (packetType !== 3) return null; // only PUBLISH carries LS requests
    const remaining = decodeRemainingLength(bytes, 1);
    if (!remaining) return null;
    const headerEnd = remaining.next;
    if (headerEnd + remaining.value !== bytes.length) return null;
    const qos = (bytes[0] >> 1) & 3;
    if (headerEnd + 2 > bytes.length) return null;
    const topicLength = (bytes[headerEnd] << 8) | bytes[headerEnd + 1];
    let pos = headerEnd + 2 + topicLength;
    if (pos > bytes.length) return null;
    const topic = new TextDecoder().decode(
      bytes.subarray(headerEnd + 2, headerEnd + 2 + topicLength)
    );
    if (!topic.includes("ls_req") && !topic.includes("ls/request")) {
      return null;
    }
    if (qos > 0) pos += 2; // packet identifier
    if (pos > bytes.length) return null;

    const payloadText = new TextDecoder().decode(bytes.subarray(pos));
    const parsed = tryParseJson(payloadText);
    if (!parsed) return null;
    const result = sanitize(parsed, 0);
    if (!result.changed) return null;
    if (result.value === DROP) return DROP;

    const newPayload = new TextEncoder().encode(JSON.stringify(result.value));
    const variableHeader = bytes.subarray(headerEnd, pos);
    const bodyLength = variableHeader.length + newPayload.length;
    const frame = new Uint8Array(
      1 + encodeRemainingLength(bodyLength).length + bodyLength
    );
    frame[0] = bytes[0];
    frame.set(encodeRemainingLength(bodyLength), 1);
    const headerSize = 1 + encodeRemainingLength(bodyLength).length;
    frame.set(variableHeader, headerSize);
    frame.set(newPayload, headerSize + variableHeader.length);
    return frame;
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

  const install = ({ isEnabled, notifyBlocked, log }) => {
    let installed = false;

    // Worker / MessagePort bridge: commands are posted to the backend
    // worker before anything reaches the network.
    const wrapPostMessage = (prototype, name) => {
      if (!prototype || typeof prototype.postMessage !== "function") return;
      const original = prototype.postMessage;
      prototype.postMessage = function (...args) {
        try {
          if (isEnabled() && args.length > 0) {
            const result = sanitize(args[0], 0);
            if (result.value === DROP) {
              log(`Blocked Messenger mark-read via ${name}`);
              notifyBlocked();
              return;
            }
            if (result.changed) {
              log(`Stripped Messenger mark-read via ${name}`);
              notifyBlocked();
              args[0] = result.value;
            }
          }
        } catch (e) {
          log(`Error in Messenger ${name} override:`, e);
        }
        return original.apply(this, args);
      };
      installed = true;
    };
    if (typeof Worker !== "undefined") wrapPostMessage(Worker.prototype, "Worker");
    if (typeof MessagePort !== "undefined") {
      wrapPostMessage(MessagePort.prototype, "MessagePort");
    }

    // MQTT over WebSocket to the chat edge.
    if (window.WebSocket) {
      const originalSend = window.WebSocket.prototype.send;
      window.WebSocket.prototype.send = function (data) {
        try {
          if (isEnabled() && /edge-chat\.(messenger|facebook)\.com/i.test(this.url || "")) {
            const bytes = toBytes(data);
            if (bytes) {
              const result = sanitizeMqttFrame(bytes);
              if (result === DROP) {
                log("Blocked Messenger mark-read MQTT frame");
                notifyBlocked();
                return;
              }
              if (result) {
                log("Stripped Messenger mark-read from MQTT frame");
                notifyBlocked();
                return originalSend.call(this, result.buffer);
              }
            }
          }
        } catch (e) {
          log("Error in Messenger WebSocket override:", e);
        }
        return originalSend.apply(this, arguments);
      };
      installed = true;
    }

    // HTTP fallback: LS batches posted to /ls_req as form data.
    if (window.fetch) {
      const originalFetch = window.fetch;
      window.fetch = async function (...args) {
        try {
          if (isEnabled()) {
            const [resource, options = {}] = args;
            const url =
              typeof resource === "string"
                ? resource
                : resource && resource.url
                  ? resource.url
                  : "";
            if (/\/ls_req/i.test(url) && typeof options.body === "string") {
              const params = new URLSearchParams(options.body);
              let changed = false;
              let dropped = false;
              for (const key of [...params.keys()]) {
                const parsed = tryParseJson(params.get(key));
                if (!parsed) continue;
                const result = sanitize(parsed, 0);
                if (result.value === DROP) dropped = true;
                else if (result.changed) {
                  params.set(key, JSON.stringify(result.value));
                  changed = true;
                }
              }
              if (dropped) {
                log("Blocked Messenger mark-read HTTP batch");
                notifyBlocked();
                return new Response(JSON.stringify({}), {
                  status: 200,
                  headers: { "Content-Type": "application/json" },
                });
              }
              if (changed) {
                log("Stripped Messenger mark-read from HTTP batch");
                notifyBlocked();
                args[1] = { ...options, body: params.toString() };
              }
            }
          }
        } catch (e) {
          log("Error in Messenger fetch override:", e);
        }
        return originalFetch.apply(this, args);
      };
      installed = true;
    }

    return installed;
  };

  window.__igav_messenger_guard = { install, isMarkReadTask, sanitize, sanitizeMqttFrame };
})();
