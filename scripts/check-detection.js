#!/usr/bin/env node
"use strict";

// Loads the real extension/shared/inject.js in a vm with a stubbed page
// environment and checks which requests it blocks, so the patterns under
// test can never drift from the shipped code.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const injectSource = fs.readFileSync(
  path.join(__dirname, "..", "extension", "shared", "inject.js"),
  "utf8"
);
const whatsappGuardSource = fs.readFileSync(
  path.join(__dirname, "..", "extension", "shared", "whatsapp-guard.js"),
  "utf8"
);
const tiktokGuardSource = fs.readFileSync(
  path.join(__dirname, "..", "extension", "shared", "tiktok-guard.js"),
  "utf8"
);
const messengerGuardSource = fs.readFileSync(
  path.join(__dirname, "..", "extension", "shared", "messenger-guard.js"),
  "utf8"
);
const zlib = require("node:zlib");

const makeEnv = (hostname) => {
  const calls = { fetch: [], xhrSend: [], beacon: [], socketSend: [], posted: [], workerPost: [] };
  const listeners = {};

  class FakeXHR {
    constructor() {
      this.headers = {};
      this.events = [];
      this.responseType = "";
    }
    open(method, url) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(name, value) {
      this.headers[name] = value;
    }
    send(body) {
      calls.xhrSend.push({ url: this.url, body });
    }
    dispatchEvent(event) {
      this.events.push(event.type);
      const handler = this[`on${event.type}`];
      if (typeof handler === "function") handler(event);
      return true;
    }
  }

  class FakeWebSocket {
    constructor(url) {
      this.url = url;
    }
    send(data) {
      calls.socketSend.push(data);
    }
  }

  const windowObj = {
    location: { hostname, href: `https://${hostname}/` },
    addEventListener: (type, fn) => {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    postMessage: (message) => calls.posted.push(message),
    fetch: async (...args) => {
      calls.fetch.push(args);
      return new Response("real", { status: 200 });
    },
    WebSocket: FakeWebSocket,
  };
  windowObj.window = windowObj;

  const navigatorObj = {
    sendBeacon: (url, data) => {
      calls.beacon.push({ url, data });
      return true;
    },
  };

  class FakeWorker {
    postMessage(message) {
      calls.workerPost.push(message);
    }
  }
  class FakeMessagePort {
    postMessage(message) {
      calls.workerPost.push(message);
    }
  }

  const sandbox = {
    Worker: FakeWorker,
    MessagePort: FakeMessagePort,
    window: windowObj,
    navigator: navigatorObj,
    XMLHttpRequest: FakeXHR,
    console,
    URL,
    URLSearchParams,
    FormData,
    TextDecoder,
    TextEncoder,
    Blob,
    Response,
    Request,
    Headers,
    Event,
    setTimeout,
    clearTimeout,
    crypto: globalThis.crypto,
    DecompressionStream: globalThis.DecompressionStream,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(whatsappGuardSource, sandbox);
  vm.runInContext(tiktokGuardSource, sandbox);
  vm.runInContext(messengerGuardSource, sandbox);
  vm.runInContext(injectSource, sandbox);

  const emitMessage = (data) => {
    (listeners.message || []).forEach((fn) => fn({ source: windowObj, data }));
  };

  return { window: windowObj, navigator: navigatorObj, calls, FakeXHR, FakeWorker, emitMessage };
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

const graphqlPost = (env, host, body, headers) =>
  env.window.fetch(`https://${host}/api/graphql`, {
    method: "POST",
    body,
    headers: headers || { "content-type": "application/x-www-form-urlencoded" },
  });

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test("instagram main seen mutation blocks with fake success", async () => {
  const env = makeEnv("www.instagram.com");
  const res = await graphqlPost(
    env,
    "www.instagram.com",
    'fb_api_req_friendly_name=PolarisStoriesV3SeenMutation&variables={"viewSeenAt":1777858343}'
  );
  assert.equal(env.calls.fetch.length, 0);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    data: {},
    extensions: { is_final: true },
    statusCode: 0,
  });
});

for (const name of [
  "PolarisAPIReelSeenMutation",
  "PolarisAPIReelSeenDirectMutation",
  "PolarisStoriesV3SeenDirectMutation",
  "usePolarisStoriesV3SeenMutation",
]) {
  test(`instagram ${name} blocks without viewSeenAt`, async () => {
    const env = makeEnv("www.instagram.com");
    await graphqlPost(
      env,
      "www.instagram.com",
      `fb_api_req_friendly_name=${name}&variables={"reelId":"1"}`
    );
    assert.equal(env.calls.fetch.length, 0);
  });
}

test("instagram friendly-name header alone blocks (doc_id-only body)", async () => {
  const env = makeEnv("www.instagram.com");
  await graphqlPost(env, "www.instagram.com", "doc_id=123&variables={}", {
    "content-type": "application/x-www-form-urlencoded",
    "x-fb-friendly-name": "PolarisStoriesV3SeenMutation",
  });
  assert.equal(env.calls.fetch.length, 0);
});

test("instagram Request-object body blocks", async () => {
  const env = makeEnv("www.instagram.com");
  const request = new Request("https://www.instagram.com/api/graphql", {
    method: "POST",
    body: "fb_api_req_friendly_name=PolarisAPIReelSeenMutation",
    headers: { "content-type": "text/plain" },
  });
  await env.window.fetch(request);
  assert.equal(env.calls.fetch.length, 0);
});

test("instagram Blob body blocks", async () => {
  const env = makeEnv("www.instagram.com");
  await graphqlPost(
    env,
    "www.instagram.com",
    new Blob(["fb_api_req_friendly_name=PolarisStoriesV3SeenMutation"])
  );
  assert.equal(env.calls.fetch.length, 0);
});

test("instagram ArrayBuffer body blocks", async () => {
  const env = makeEnv("www.instagram.com");
  await graphqlPost(
    env,
    "www.instagram.com",
    new TextEncoder().encode("fb_api_req_friendly_name=PolarisStoriesV3SeenMutation").buffer
  );
  assert.equal(env.calls.fetch.length, 0);
});

test("instagram text/plain content type still blocks", async () => {
  const env = makeEnv("www.instagram.com");
  await graphqlPost(
    env,
    "www.instagram.com",
    '{"viewSeenAt":1}',
    { "content-type": "text/plain" }
  );
  assert.equal(env.calls.fetch.length, 0);
});

test("instagram unrelated GraphQL passes through", async () => {
  const env = makeEnv("www.instagram.com");
  const res = await graphqlPost(
    env,
    "www.instagram.com",
    "fb_api_req_friendly_name=PolarisStoriesV3ReelPageGalleryQuery"
  );
  assert.equal(env.calls.fetch.length, 1);
  assert.equal(await res.text(), "real");
});

test("instagram legacy reel seen XHR blocks with fake load events", async () => {
  const env = makeEnv("www.instagram.com");
  const xhr = new env.FakeXHR();
  xhr.open("POST", "https://www.instagram.com/api/v1/stories/reel/seen");
  xhr.send("reelId=1");
  assert.equal(env.calls.xhrSend.length, 0);
  await tick();
  assert.equal(xhr.status, 200);
  assert.deepEqual(xhr.events, ["readystatechange", "load", "loadend"]);
});

test("instagram XHR friendly-name header blocks", async () => {
  const env = makeEnv("www.instagram.com");
  const xhr = new env.FakeXHR();
  xhr.open("POST", "https://www.instagram.com/api/graphql");
  xhr.setRequestHeader("X-Fb-Friendly-Name", "PolarisAPIReelSeenDirectMutation");
  xhr.send("doc_id=123");
  assert.equal(env.calls.xhrSend.length, 0);
});

test("instagram sendBeacon seen marker blocks and reports success", async () => {
  const env = makeEnv("www.instagram.com");
  const ok = env.navigator.sendBeacon(
    "https://www.instagram.com/ajax/bz",
    "event=PolarisStoriesV3SeenMutation"
  );
  assert.equal(ok, true);
  assert.equal(env.calls.beacon.length, 0);
});

test("instagram unrelated sendBeacon passes through", async () => {
  const env = makeEnv("www.instagram.com");
  env.navigator.sendBeacon("https://www.instagram.com/ajax/bz", "event=page_view");
  assert.equal(env.calls.beacon.length, 1);
});

for (const name of [
  "storiesUpdateSeenStateMutation",
  "StoriesReaderUpdateSeenStateMutation",
  "CometStoriesSeenMutation",
  "DirectStorySeenMutation",
  "StoryCardSeenMutation",
]) {
  test(`facebook ${name} blocks`, async () => {
    const env = makeEnv("www.facebook.com");
    await graphqlPost(
      env,
      "www.facebook.com",
      `fb_api_req_friendly_name=${name}&variables={"input":{"story_id":"1"}}`
    );
    assert.equal(env.calls.fetch.length, 0);
  });
}

test("facebook unrelated GraphQL passes through", async () => {
  const env = makeEnv("www.facebook.com");
  await graphqlPost(
    env,
    "www.facebook.com",
    "fb_api_req_friendly_name=CometNotificationsQuery"
  );
  assert.equal(env.calls.fetch.length, 1);
});

test("disabled state from bootstrap lets seen requests through", async () => {
  const env = makeEnv("www.instagram.com");
  env.emitMessage({ source: "igav", type: "state", enabled: false });
  await graphqlPost(
    env,
    "www.instagram.com",
    "fb_api_req_friendly_name=PolarisStoriesV3SeenMutation"
  );
  assert.equal(env.calls.fetch.length, 1);
});

test("interceptor announces ready for the state handshake", async () => {
  const env = makeEnv("www.instagram.com");
  assert.ok(
    env.calls.posted.some((m) => m.source === "igav" && m.type === "ready")
  );
});

// --- WhatsApp Noise-frame tests -------------------------------------------
// Simulate WhatsApp Web: it imports a raw AES-GCM encrypt-only key (which the
// guard captures), then sends length-prefixed Noise frames whose plaintext is
// a flags byte plus a binary stanza.

const WA_TOKEN = { iq: 25, receipt: 7, type: 4, read: 42, played: 202, delivery: 123 };

const waStanza = (tagByte, typeBytes) => {
  // <receipt to="1234@s.whatsapp.net" id="ABC" type="...">
  // listSize = 1 tag + 3 attribute pairs = 7
  return new Uint8Array([
    7,
    tagByte,
    17, // to
    250, 252, 4, 0x31, 0x32, 0x33, 0x34, 3, // JID pair: "1234" + s.whatsapp.net
    8, // id
    252, 3, 0x41, 0x42, 0x43, // "ABC"
    WA_TOKEN.type,
    ...typeBytes,
  ]);
};

const waSetup = async () => {
  const env = makeEnv("web.whatsapp.com");
  const keyBytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  // WhatsApp imports its Noise write key; the guard hook captures a copy.
  await globalThis.crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, [
    "encrypt",
  ]);
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    keyBytes,
    "AES-GCM",
    false,
    ["encrypt", "decrypt"]
  );
  const iv = (counter) => {
    const bytes = new Uint8Array(12);
    new DataView(bytes.buffer).setUint32(8, counter);
    return bytes;
  };
  const frame = async (counter, plaintext) => {
    const ciphertext = new Uint8Array(
      await globalThis.crypto.subtle.encrypt(
        { name: "AES-GCM", iv: iv(counter) },
        key,
        plaintext
      )
    );
    const out = new Uint8Array(3 + ciphertext.length);
    out[0] = (ciphertext.length >> 16) & 0xff;
    out[1] = (ciphertext.length >> 8) & 0xff;
    out[2] = ciphertext.length & 0xff;
    out.set(ciphertext, 3);
    return out;
  };
  const plainFrame = (counter, stanza) =>
    frame(counter, new Uint8Array([0, ...stanza]));
  const decryptSent = async (sent, counter) => {
    const bytes = new Uint8Array(sent);
    const length = (bytes[0] << 16) | (bytes[1] << 8) | bytes[2];
    const plaintext = await globalThis.crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv(counter) },
      key,
      bytes.subarray(3, 3 + length)
    );
    return new Uint8Array(plaintext);
  };
  const socket = new env.window.WebSocket("wss://web.whatsapp.com/ws/chat");
  const waitForSent = async (count) => {
    for (let i = 0; i < 100 && env.calls.socketSend.length < count; i += 1) {
      await tick();
    }
    assert.equal(env.calls.socketSend.length, count);
  };
  return { env, socket, frame, plainFrame, decryptSent, waitForSent };
};

test("whatsapp read receipt frame is rewritten to iq, same counter", async () => {
  const { env, socket, plainFrame, decryptSent, waitForSent } = await waSetup();
  const stanza = waStanza(WA_TOKEN.receipt, [WA_TOKEN.read]);
  socket.send((await plainFrame(0, stanza)).buffer);
  await waitForSent(1);
  const plaintext = await decryptSent(env.calls.socketSend[0], 0);
  assert.equal(plaintext[0], 0); // flags
  assert.equal(plaintext[1], 7); // list size unchanged
  assert.equal(plaintext[2], WA_TOKEN.iq); // tag rewritten receipt -> iq
  assert.deepEqual(plaintext.subarray(3), stanza.subarray(2));
});

test("whatsapp status read-self receipt (double-byte token) blocks", async () => {
  const { env, socket, plainFrame, decryptSent, waitForSent } = await waSetup();
  // type="read-self" is dictionary 0, index 0.
  const stanza = waStanza(WA_TOKEN.receipt, [236, 0]);
  socket.send((await plainFrame(0, stanza)).buffer);
  await waitForSent(1);
  const plaintext = await decryptSent(env.calls.socketSend[0], 0);
  assert.equal(plaintext[2], WA_TOKEN.iq);
});

test("whatsapp delivery receipt passes byte-identical", async () => {
  const { env, socket, plainFrame, waitForSent } = await waSetup();
  const sent = await plainFrame(0, waStanza(WA_TOKEN.receipt, [WA_TOKEN.delivery]));
  socket.send(sent.buffer);
  await waitForSent(1);
  assert.deepEqual(new Uint8Array(env.calls.socketSend[0]), sent);
});

test("whatsapp counter advances across mixed frames", async () => {
  const { env, socket, plainFrame, decryptSent, waitForSent } = await waSetup();
  const message = await plainFrame(0, waStanza(19, [123])); // message-ish node
  const receipt = await plainFrame(1, waStanza(WA_TOKEN.receipt, [WA_TOKEN.read]));
  socket.send(message.buffer);
  socket.send(receipt.buffer);
  await waitForSent(2);
  assert.deepEqual(new Uint8Array(env.calls.socketSend[0]), message);
  const plaintext = await decryptSent(env.calls.socketSend[1], 1);
  assert.equal(plaintext[2], WA_TOKEN.iq);
});

test("whatsapp compressed read receipt blocks", async () => {
  const { env, socket, frame, decryptSent, waitForSent } = await waSetup();
  const stanza = waStanza(WA_TOKEN.receipt, [WA_TOKEN.read]);
  const compressed = zlib.deflateSync(stanza);
  const sent = await frame(0, new Uint8Array([2, ...compressed]));
  socket.send(sent.buffer);
  await waitForSent(1);
  const plaintext = await decryptSent(env.calls.socketSend[0], 0);
  assert.equal(plaintext[0], 0); // resent uncompressed
  assert.equal(plaintext[2], WA_TOKEN.iq);
});

test("whatsapp disabled passes receipts and resyncs after re-enable", async () => {
  const { env, socket, plainFrame, decryptSent, waitForSent } = await waSetup();
  env.emitMessage({ source: "igav", type: "state", enabled: false });
  const first = await plainFrame(0, waStanza(WA_TOKEN.receipt, [WA_TOKEN.read]));
  socket.send(first.buffer);
  await waitForSent(1);
  assert.deepEqual(new Uint8Array(env.calls.socketSend[0]), first);
  env.emitMessage({ source: "igav", type: "state", enabled: true });
  const second = await plainFrame(1, waStanza(WA_TOKEN.receipt, [WA_TOKEN.read]));
  socket.send(second.buffer);
  await waitForSent(2);
  const plaintext = await decryptSent(env.calls.socketSend[1], 1);
  assert.equal(plaintext[2], WA_TOKEN.iq);
});

test("whatsapp frame without captured key passes through", async () => {
  const env = makeEnv("web.whatsapp.com");
  const socket = new env.window.WebSocket("wss://web.whatsapp.com/ws/chat");
  const junk = new Uint8Array([0, 0, 4, 1, 2, 3, 4]);
  socket.send(junk.buffer);
  await tick();
  await tick();
  assert.equal(env.calls.socketSend.length, 1);
  assert.deepEqual(new Uint8Array(env.calls.socketSend[0]), junk);
});


test("instagram DM mark-read mutation blocks", async () => {
  const env = makeEnv("www.instagram.com");
  await graphqlPost(
    env,
    "www.instagram.com",
    "fb_api_req_friendly_name=useIGDMarkThreadAsReadMutation&variables={}",
    { "x-fb-friendly-name": "useIGDMarkThreadAsReadMutation" }
  );
  assert.equal(env.calls.fetch.length, 0);
});

test("instagram DM mark-read validation mutation blocks", async () => {
  const env = makeEnv("www.instagram.com");
  await graphqlPost(
    env,
    "www.instagram.com",
    "fb_api_req_friendly_name=useIGDMarkThreadAsReadValidationMutation"
  );
  assert.equal(env.calls.fetch.length, 0);
});

test("instagram DM legacy seen endpoint blocks", async () => {
  const env = makeEnv("www.instagram.com");
  await env.window.fetch(
    "https://www.instagram.com/api/v1/direct_v2/threads/123/items/456/seen/",
    { method: "POST" }
  );
  assert.equal(env.calls.fetch.length, 0);
});

const varint = (value) => {
  const out = [];
  let rest = BigInt(value);
  do {
    let byte = Number(rest & 0x7fn);
    rest >>= 7n;
    if (rest > 0n) byte |= 0x80;
    out.push(byte);
  } while (rest > 0n);
  return out;
};
const lenField = (field, payload) => [
  ...varint((field << 3) | 2),
  ...varint(payload.length),
  ...payload,
];
const tiktokFrame = (bodyField) => {
  const body = lenField(bodyField, [1, 2, 3]);
  const request = lenField(8, body);
  const frame = [
    ...lenField(7, [...new TextEncoder().encode("pb")]),
    ...lenField(8, request),
  ];
  return new Uint8Array(frame);
};

test("tiktok DM mark-read frame drops", async () => {
  const env = makeEnv("www.tiktok.com");
  const socket = new env.window.WebSocket("wss://im-ws-sg.tiktok.com/ws/v2");
  socket.send(tiktokFrame(604).buffer);
  assert.equal(env.calls.socketSend.length, 0);
});

test("tiktok other IM frame passes through", async () => {
  const env = makeEnv("www.tiktok.com");
  const socket = new env.window.WebSocket("wss://im-ws-sg.tiktok.com/ws/v2");
  const frame = tiktokFrame(100);
  socket.send(frame.buffer);
  assert.equal(env.calls.socketSend.length, 1);
});

test("tiktok story view request blocks best-effort", async () => {
  const env = makeEnv("www.tiktok.com");
  await env.window.fetch("https://www.tiktok.com/api/story/view/?aid=1988", {
    method: "POST",
  });
  assert.equal(env.calls.fetch.length, 0);
});

test("tiktok story list request passes through", async () => {
  const env = makeEnv("www.tiktok.com");
  await env.window.fetch(
    "https://www.tiktok.com/api/story/item_list/?aid=1988"
  );
  assert.equal(env.calls.fetch.length, 1);
});


const markReadTask = {
  label: "21",
  payload: JSON.stringify({
    thread_id: "123",
    last_read_watermark_ts: 1777858343000,
    sync_group: 1,
  }),
  queue_name: "mrq.123",
};
const sendTask = {
  label: "46",
  payload: JSON.stringify({ thread_id: "123", text: "hello" }),
  queue_name: "msq.123",
};
const mqttPublish = (topic, payloadObject) => {
  const topicBytes = new TextEncoder().encode(topic);
  const payload = new TextEncoder().encode(JSON.stringify(payloadObject));
  const body = new Uint8Array(2 + topicBytes.length + payload.length);
  body[0] = topicBytes.length >> 8;
  body[1] = topicBytes.length & 0xff;
  body.set(topicBytes, 2);
  body.set(payload, 2 + topicBytes.length);
  const remaining = [];
  let rest = body.length;
  do {
    let byte = rest % 128;
    rest = Math.floor(rest / 128);
    if (rest > 0) byte |= 0x80;
    remaining.push(byte);
  } while (rest > 0);
  const frame = new Uint8Array(1 + remaining.length + body.length);
  frame[0] = 0x30;
  frame.set(remaining, 1);
  frame.set(body, 1 + remaining.length);
  return frame;
};
const mqttPayload = (frame) => {
  let pos = 1;
  while (frame[pos] & 0x80) pos += 1;
  pos += 1;
  const topicLength = (frame[pos] << 8) | frame[pos + 1];
  pos += 2 + topicLength;
  return JSON.parse(new TextDecoder().decode(frame.subarray(pos)));
};

test("messenger MQTT mixed batch strips mark-read, keeps send", async () => {
  const env = makeEnv("www.messenger.com");
  const socket = new env.window.WebSocket("wss://edge-chat.messenger.com/chat");
  socket.send(
    mqttPublish("/ls_req", {
      type: 3,
      payload: { tasks: [sendTask, markReadTask] },
    }).buffer
  );
  assert.equal(env.calls.socketSend.length, 1);
  const sent = mqttPayload(new Uint8Array(env.calls.socketSend[0]));
  assert.equal(sent.payload.tasks.length, 1);
  assert.equal(sent.payload.tasks[0].label, "46");
});

test("messenger MQTT mark-read-only batch drops", async () => {
  const env = makeEnv("www.messenger.com");
  const socket = new env.window.WebSocket("wss://edge-chat.messenger.com/chat");
  socket.send(
    mqttPublish("/ls_req", { type: 3, payload: { tasks: [markReadTask] } }).buffer
  );
  assert.equal(env.calls.socketSend.length, 0);
});

test("messenger worker bridge strips mark-read task", async () => {
  const env = makeEnv("www.facebook.com");
  const worker = new env.FakeWorker();
  worker.postMessage({ command: "issueTasks", tasks: [sendTask, markReadTask] });
  assert.equal(env.calls.workerPost.length, 1);
  assert.equal(env.calls.workerPost[0].tasks.length, 1);
  assert.equal(env.calls.workerPost[0].tasks[0].label, "46");
});

test("messenger HTTP ls_req mark-read batch blocks", async () => {
  const env = makeEnv("www.messenger.com");
  const body = new URLSearchParams({
    payload: JSON.stringify({ tasks: [markReadTask] }),
  }).toString();
  const res = await env.window.fetch("https://www.messenger.com/ls_req", {
    method: "POST",
    body,
  });
  assert.equal(env.calls.fetch.length, 0);
  assert.equal(res.status, 200);
});

test("messenger send-only batch passes through untouched", async () => {
  const env = makeEnv("www.messenger.com");
  const socket = new env.window.WebSocket("wss://edge-chat.messenger.com/chat");
  const frame = mqttPublish("/ls_req", {
    type: 3,
    payload: { tasks: [sendTask] },
  });
  socket.send(frame.buffer);
  assert.equal(env.calls.socketSend.length, 1);
  assert.deepEqual(new Uint8Array(env.calls.socketSend[0]), frame);
});


test("tiktok story sec and stats requests block best-effort", async () => {
  const env = makeEnv("www.tiktok.com");
  await env.window.fetch("https://www.tiktok.com/api/story/sec/123?aid=1988", {
    method: "POST",
  });
  await env.window.fetch("https://www.tiktok.com/api/item/stats/?aid=1988", {
    method: "POST",
  });
  await env.window.fetch("https://analytics.tiktok.com/log", {
    method: "POST",
  });
  assert.equal(env.calls.fetch.length, 0);
});

test("non-supported host passes through", async () => {
  const env = makeEnv("example.com");
  await env.window.fetch("https://example.com/api/graphql", {
    method: "POST",
    body: '{"viewSeenAt":1}',
  });
  assert.equal(env.calls.fetch.length, 1);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of cases) {
    try {
      await fn();
      console.log(`PASS ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`FAIL ${name}`);
      console.error(error);
    }
  }
  if (failed > 0) {
    console.error(`${failed} case(s) failed`);
    process.exit(1);
  }
  console.log(`All ${cases.length} cases passed`);
})();
