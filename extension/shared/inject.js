// Injected into page context to block story view tracking.
// On MV3 this file is registered directly as a MAIN world content script at
// document_start; on MV2 (Firefox) content-bootstrap.js injects it via a
// script tag, also at document_start. Either way it must patch fetch/XHR
// before page code captures the originals, so it starts enabled and only
// turns off when the isolated-world bootstrap reports the stored toggle.
// Story-seen requests happen long after page load, by which time the stored
// state has arrived.
(function () {
  "use strict";

  if (window.__igav_injected) {
    return;
  }
  window.__igav_injected = true;

  const config = {
    debug: false,
    maxInspectBytes: 65536,
    platforms: [
      {
        name: "instagram",
        hostPattern: /(^|\.)instagram\.com$/i,
        graphQLPatterns: [/\/api\/graphql/i, /\/graphql\//i, /graphql\/query/i],
        urlPatterns:
          /media\/seen|api\/v1\/stories\/(?:reel\/)?seen|stories\/reel\/seen|stories_record_view|StoriesViewEvent|direct_v2\/threads\/[^/]+\/items\/[^/]+\/seen/i,
        // Polaris\w*Seen\w*Mutation covers PolarisStoriesV3SeenMutation,
        // PolarisStoriesV3SeenDirectMutation, PolarisAPIReelSeenMutation and
        // PolarisAPIReelSeenDirectMutation, plus future renames in that shape.
        // IGDMarkThreadAsRead covers useIGDMarkThreadAsReadMutation and its
        // validation companion, the DM read-receipt mutations.
        bodyPatterns:
          /Polaris\w*Seen\w*Mutation|PolarisDirectMarkAsSeenMutation|IGDMarkThreadAsRead|view_seen_at|viewSeenAt|mark_seen|stories_seen|StoriesViewEventRequestMutation|story_reel_view/i,
      },
      {
        name: "facebook",
        hostPattern: /(^|\.)facebook\.com$/i,
        graphQLPatterns: [/\/api\/graphql/i, /\/graphql/i],
        urlPatterns: /stories_record_view|StoriesViewEvent|stories\/reel\/seen/i,
        // Stories\w*Seen\w*Mutation covers storiesUpdateSeenStateMutation,
        // StoriesReaderUpdateSeenStateMutation and CometStoriesSeenMutation;
        // Story\w*Seen\w*Mutation covers DirectStorySeenMutation and
        // StoryCardSeenMutation.
        bodyPatterns:
          /Stories\w*Seen\w*Mutation|Story\w*Seen\w*Mutation|storiesUpdateSeenState|direct_message_thread_update_seen_state|stories_record_view|story_view|story_seen|view_seen_at|viewSeenAt/i,
      },
      {
        // DM read receipts travel over the Frontier WebSocket and are
        // handled by tiktok-guard.js. The HTTP patterns are a best-effort
        // fallback for story-view and mark-read calls; no public capture
        // of a TikTok story-seen endpoint exists yet.
        name: "tiktok",
        hostPattern: /(^|\.)tiktok\.com$/i,
        graphQLPatterns: [],
        urlPatterns:
          /story\/(?:view|sec\/)|story[^?]*(?:seen|read|mark)|aweme\/stats|item\/stats|\/interaction\/|(?:conversation|im)\/mark_read|mark_read|(?:analytics|mcs(?:-[a-z]+)?|mon(?:-[a-z]+)?|log(?:-[a-z]+)?)\.tiktokv?\.com/i,
        bodyPatterns: /a^/,
      },
      {
        // Read receipts are Lightspeed tasks handled by
        // messenger-guard.js; these patterns cover the legacy endpoint
        // and friendly names if they ever appear over HTTP.
        name: "messenger",
        hostPattern: /(^|\.)messenger\.com$/i,
        graphQLPatterns: [/\/api\/graphql/i, /\/graphql/i],
        urlPatterns: /change_read_status/i,
        bodyPatterns:
          /LSMarkThreadRead|MWMarkThreadRead|MarkThreadAsRead|direct_message_thread_update_seen_state/i,
      },
      {
        // Read receipts travel inside Noise-encrypted WebSocket frames and
        // are handled by whatsapp-guard.js, not by the HTTP patterns below.
        name: "whatsapp",
        hostPattern: /^web\.whatsapp\.com$/i,
        graphQLPatterns: [],
        urlPatterns: /a^/,
        bodyPatterns: /a^/,
      },
    ],
  };

  const FAKE_GRAPHQL_BODY = JSON.stringify({
    data: {},
    extensions: { is_final: true },
    statusCode: 0,
  });

  let enabled = true;

  const log = (...args) => {
    if (config.debug) {
      console.log("[Instagram Anonymous Story Viewer]", ...args);
    }
  };

  const postToBootstrap = (type) => {
    try {
      window.postMessage({ source: "igav", type }, "*");
    } catch (_e) {
      // Ignore messaging errors.
    }
  };

  const notifyBlocked = () => postToBootstrap("blocked");

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data || {};
    if (data.source !== "igav" || data.type !== "state") return;
    if (typeof data.enabled === "boolean") {
      enabled = data.enabled;
    }
  });

  const isPlainObject = (value) =>
    Object.prototype.toString.call(value) === "[object Object]";

  // Tag check instead of instanceof so cross-realm buffers still match.
  const isArrayBuffer = (value) =>
    Object.prototype.toString.call(value) === "[object ArrayBuffer]";

  const getCurrentPlatform = () => {
    const host = window.location && window.location.hostname;
    return config.platforms.find((platform) => platform.hostPattern.test(host));
  };

  const platform = getCurrentPlatform();

  const normalizeUrl = (url) => {
    if (!url) return "";
    try {
      return new URL(String(url), window.location.href).href;
    } catch (_e) {
      return typeof url === "string" ? url : String(url || "");
    }
  };

  const isGraphQLUrl = (url) => {
    if (!platform || !url || typeof url !== "string") return false;
    return platform.graphQLPatterns.some((pattern) => pattern.test(url));
  };

  const shouldBlockUrl = (url) => {
    if (!platform) return false;
    if (!url || typeof url !== "string") return false;
    try {
      return platform.urlPatterns.test(url);
    } catch (e) {
      log("Error checking request URL:", e);
      return false;
    }
  };

  const shouldBlockBody = (bodyStr) => {
    if (!platform) return false;
    if (!bodyStr) return false;
    try {
      return platform.bodyPatterns.test(bodyStr);
    } catch (e) {
      log("Error checking request body:", e);
      return false;
    }
  };

  // The operation name also travels in the x-fb-friendly-name header, which
  // still identifies the mutation if the body ever becomes doc_id-only.
  const shouldBlockFriendlyName = (friendlyName) =>
    Boolean(friendlyName) && shouldBlockBody(String(friendlyName));

  const shouldBlockRequest = (url, bodyStr, friendlyName) => {
    if (!enabled || !platform) return false;
    if (shouldBlockFriendlyName(friendlyName)) return true;
    if (shouldBlockUrl(url)) return true;
    return isGraphQLUrl(url) && shouldBlockBody(bodyStr);
  };

  const getHeader = (headers, key) => {
    if (!headers || !key) return "";
    try {
      if (typeof headers.get === "function") {
        return headers.get(key) || "";
      }
      if (Array.isArray(headers)) {
        const found = headers.find(
          ([name]) => String(name).toLowerCase() === key.toLowerCase()
        );
        return found ? String(found[1] || "") : "";
      }
      if (typeof headers === "object") {
        for (const name of Object.keys(headers)) {
          if (name.toLowerCase() === key.toLowerCase()) {
            return String(headers[name] || "");
          }
        }
      }
    } catch (_e) {
      return "";
    }
    return "";
  };

  const decodeBytes = (bytes) => {
    try {
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    } catch (_e) {
      return "";
    }
  };

  const bodyToString = (body) => {
    if (!body) return "";
    if (typeof body === "string") return body;
    if (body instanceof URLSearchParams) return body.toString();
    if (body instanceof FormData) {
      try {
        const params = new URLSearchParams();
        for (const [name, value] of body.entries()) {
          params.append(name, typeof value === "string" ? value : "[file]");
        }
        return params.toString();
      } catch (_e) {
        return "";
      }
    }
    if (isArrayBuffer(body)) {
      return decodeBytes(
        new Uint8Array(body, 0, Math.min(body.byteLength, config.maxInspectBytes))
      );
    }
    if (ArrayBuffer.isView(body)) {
      const length = Math.min(body.byteLength, config.maxInspectBytes);
      return decodeBytes(new Uint8Array(body.buffer, body.byteOffset, length));
    }
    if (Array.isArray(body) || isPlainObject(body)) {
      try {
        return JSON.stringify(body);
      } catch (_e) {
        return "";
      }
    }
    return "";
  };

  const bodyToStringAsync = async (body) => {
    if (typeof Blob !== "undefined" && body instanceof Blob) {
      if (body.size > config.maxInspectBytes * 16) return "";
      try {
        return await body.text();
      } catch (_e) {
        return "";
      }
    }
    return bodyToString(body);
  };

  const fakeFetchResponse = () =>
    new Response(FAKE_GRAPHQL_BODY, {
      status: 200,
      statusText: "OK",
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });

  const fakeXhrSuccess = (xhr, url) => {
    // Answer like a successful GraphQL call so Relay does not error or retry
    // through another transport.
    setTimeout(() => {
      try {
        const define = (key, value) =>
          Object.defineProperty(xhr, key, { configurable: true, get: () => value });
        let response = FAKE_GRAPHQL_BODY;
        if (xhr.responseType === "json") {
          response = JSON.parse(FAKE_GRAPHQL_BODY);
        } else if (xhr.responseType === "arraybuffer") {
          response = new TextEncoder().encode(FAKE_GRAPHQL_BODY).buffer;
        } else if (xhr.responseType === "blob") {
          response = new Blob([FAKE_GRAPHQL_BODY], { type: "application/json" });
        }
        define("readyState", 4);
        define("status", 200);
        define("statusText", "OK");
        define("responseURL", url);
        define("responseText", FAKE_GRAPHQL_BODY);
        define("response", response);
        xhr.dispatchEvent(new Event("readystatechange"));
        xhr.dispatchEvent(new Event("load"));
        xhr.dispatchEvent(new Event("loadend"));
      } catch (e) {
        log("Error faking XHR success:", e);
      }
    }, 0);
  };

  const originalXMLOpen = XMLHttpRequest.prototype.open;
  const originalXMLSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  const originalXMLSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (...args) {
    try {
      const url = args[1];
      this._igav_url = typeof url === "string" ? url : String(url || "");
      this._igav_friendly_name = "";
    } catch (_e) {
      this._igav_url = "";
    }
    return originalXMLOpen.apply(this, args);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    try {
      if (
        typeof name === "string" &&
        name.toLowerCase() === "x-fb-friendly-name"
      ) {
        this._igav_friendly_name = String(value || "");
      }
    } catch (_e) {
      // Ignore header parsing errors.
    }
    return originalXMLSetHeader.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    try {
      const url = normalizeUrl(this._igav_url || this.responseURL || "");
      // Blob bodies cannot be read synchronously; URL and friendly-name
      // checks above still apply to them.
      const bodyStr = bodyToString(args[0]);
      if (shouldBlockRequest(url, bodyStr, this._igav_friendly_name)) {
        log("Blocked XMLHttpRequest story seen tracking request");
        notifyBlocked();
        fakeXhrSuccess(this, url);
        return;
      }
      return originalXMLSend.apply(this, args);
    } catch (e) {
      log("Error in XMLHttpRequest override:", e);
      return originalXMLSend.apply(this, args);
    }
  };

  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    try {
      if (!enabled || !platform) {
        return await originalFetch.apply(this, args);
      }
      const [resource, options = {}] = args;
      const url =
        typeof resource === "string"
          ? resource
          : resource instanceof URL
            ? resource.href
            : resource && resource.url
              ? resource.url
              : "";
      const normalizedUrl = normalizeUrl(url);
      const friendlyName =
        getHeader(options.headers, "x-fb-friendly-name") ||
        (typeof Request !== "undefined" && resource instanceof Request
          ? resource.headers.get("x-fb-friendly-name") || ""
          : "");

      if (shouldBlockRequest(normalizedUrl, "", friendlyName)) {
        log("Blocked Fetch story seen tracking request");
        notifyBlocked();
        return fakeFetchResponse();
      }

      if (!isGraphQLUrl(normalizedUrl)) {
        return await originalFetch.apply(this, args);
      }

      let bodyStr = "";
      if (options.body !== undefined && options.body !== null) {
        bodyStr = await bodyToStringAsync(options.body);
      } else if (typeof Request !== "undefined" && resource instanceof Request) {
        try {
          bodyStr = await resource.clone().text();
        } catch (_e) {
          bodyStr = "";
        }
      }

      if (shouldBlockBody(bodyStr)) {
        log("Blocked Fetch story seen tracking request");
        notifyBlocked();
        return fakeFetchResponse();
      }

      return await originalFetch.apply(this, args);
    } catch (e) {
      log("Error in Fetch override:", e);
      return originalFetch.apply(this, args);
    }
  };

  const originalSendBeacon =
    typeof navigator !== "undefined" && navigator.sendBeacon
      ? navigator.sendBeacon.bind(navigator)
      : null;
  if (originalSendBeacon) {
    navigator.sendBeacon = function (url, data) {
      try {
        if (enabled && platform) {
          const normalizedUrl = normalizeUrl(
            typeof url === "string" ? url : url && url.href ? url.href : ""
          );
          // Beacons go to logging endpoints rather than GraphQL, so a seen
          // marker anywhere in the body counts here.
          if (shouldBlockUrl(normalizedUrl) || shouldBlockBody(bodyToString(data))) {
            log("Blocked sendBeacon story seen tracking request");
            notifyBlocked();
            return true;
          }
        }
      } catch (e) {
        log("Error in sendBeacon override:", e);
      }
      return originalSendBeacon(url, data);
    };
  }

  let whatsappGuardInstalled = false;
  if (
    platform &&
    platform.name === "whatsapp" &&
    window.__igav_whatsapp_guard &&
    typeof window.__igav_whatsapp_guard.install === "function"
  ) {
    try {
      whatsappGuardInstalled = window.__igav_whatsapp_guard.install({
        isEnabled: () => enabled,
        notifyBlocked,
        log,
      });
    } catch (e) {
      log("Error installing WhatsApp guard:", e);
    }
  }

  let tiktokGuardInstalled = false;
  if (
    platform &&
    platform.name === "tiktok" &&
    window.__igav_tiktok_guard &&
    typeof window.__igav_tiktok_guard.install === "function"
  ) {
    try {
      tiktokGuardInstalled = window.__igav_tiktok_guard.install({
        isEnabled: () => enabled,
        notifyBlocked,
        log,
      });
    } catch (e) {
      log("Error installing TikTok guard:", e);
    }
  }

  let messengerGuardInstalled = false;
  const messengerHost =
    platform &&
    (platform.name === "facebook" || platform.name === "messenger");
  const mawProxyHost =
    window.location && window.location.hostname === "www.fbsbx.com";
  if (
    (messengerHost || mawProxyHost) &&
    window.__igav_messenger_guard &&
    typeof window.__igav_messenger_guard.install === "function"
  ) {
    try {
      messengerGuardInstalled = window.__igav_messenger_guard.install({
        isEnabled: () => enabled,
        notifyBlocked,
        log,
      });
    } catch (e) {
      log("Error installing Messenger guard:", e);
    }
  }

  const protectOverrides = () => {
    try {
      Object.defineProperty(window, "fetch", {
        value: window.fetch,
        writable: false,
        configurable: false,
      });

      Object.defineProperty(XMLHttpRequest.prototype, "send", {
        value: XMLHttpRequest.prototype.send,
        writable: false,
        configurable: false,
      });

      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", {
          value: navigator.sendBeacon,
          writable: false,
          configurable: false,
        });
      }

      if ((whatsappGuardInstalled || tiktokGuardInstalled || messengerGuardInstalled) && window.WebSocket) {
        Object.defineProperty(window, "WebSocket", {
          value: window.WebSocket,
          writable: false,
          configurable: false,
        });
      }
    } catch (e) {
      log("Error protecting overrides:", e);
    }
  };

  try {
    protectOverrides();
    log("Script initialized successfully");
  } catch (e) {
    console.error("[Instagram Anonymous Story Viewer] Initialization error:", e);
  }

  // Ask the bootstrap for the stored toggle state. It also pushes state on
  // load and on storage changes, so both load orders are covered.
  postToBootstrap("ready");
})();
