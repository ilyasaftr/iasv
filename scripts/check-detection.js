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

const makeEnv = (hostname) => {
  const calls = { fetch: [], xhrSend: [], beacon: [], socketSend: [], posted: [] };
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

  const sandbox = {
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
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(injectSource, sandbox);

  const emitMessage = (data) => {
    (listeners.message || []).forEach((fn) => fn({ source: windowObj, data }));
  };

  return { window: windowObj, navigator: navigatorObj, calls, FakeXHR, emitMessage };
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
  assert.deepEqual(await res.json(), { data: {}, extensions: { is_final: true } });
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

test("whatsapp status read WebSocket text blocks", async () => {
  const env = makeEnv("web.whatsapp.com");
  const socket = new env.window.WebSocket("wss://web.whatsapp.com/ws");
  socket.send('<message to="status@broadcast" type="read"><receipt /></message>');
  assert.equal(env.calls.socketSend.length, 0);
});

test("whatsapp unrelated WebSocket payload passes", async () => {
  const env = makeEnv("web.whatsapp.com");
  const socket = new env.window.WebSocket("wss://web.whatsapp.com/ws");
  socket.send('{"type":"chat","body":"hello"}');
  assert.equal(env.calls.socketSend.length, 1);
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
