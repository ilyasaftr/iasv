(() => {
  "use strict";

  if (window.__igav_bootstrapped) {
    return;
  }
  window.__igav_bootstrapped = true;

  const api = typeof browser !== "undefined" ? browser : chrome;
  const STORAGE_ENABLED = "enabled_instagram";
  const STORAGE_BLOCKED = "blocked_instagram";
  let queue = Promise.resolve();
  // null until storage resolves; the interceptor defaults to enabled, which
  // matches the stored default, and corrects itself when state arrives.
  let currentEnabled = null;

  const getStorage = () =>
    new Promise((resolve) => {
      const defaults = { [STORAGE_ENABLED]: true, [STORAGE_BLOCKED]: 0 };
      const handle = (result) => resolve(result || defaults);

      try {
        const maybePromise = api.storage.local.get(defaults);
        if (maybePromise && typeof maybePromise.then === "function") {
          maybePromise.then(handle).catch(() => resolve(defaults));
          return;
        }
      } catch (_e) {
        // Fall back to callback style below.
      }

      try {
        api.storage.local.get(defaults, handle);
      } catch (_e) {
        resolve(defaults);
      }
    });

  const setStorage = (payload) =>
    new Promise((resolve) => {
      const done = () => resolve();

      try {
        const maybePromise = api.storage.local.set(payload);
        if (maybePromise && typeof maybePromise.then === "function") {
          maybePromise.then(done).catch(done);
          return;
        }
      } catch (_e) {
        // Fall back to callback style below.
      }

      try {
        api.storage.local.set(payload, done);
      } catch (_e) {
        resolve();
      }
    });

  const incrementBlocked = () => {
    queue = queue.then(async () => {
      const current = await getStorage();
      const next = Number(current[STORAGE_BLOCKED] || 0) + 1;
      await setStorage({ [STORAGE_BLOCKED]: next });
    });
  };

  const sendState = () => {
    if (currentEnabled === null) return;
    try {
      window.postMessage(
        { source: "igav", type: "state", enabled: currentEnabled },
        "*"
      );
    } catch (_e) {
      // Ignore messaging errors.
    }
  };

  const setupMessageListener = () => {
    window.addEventListener("message", (event) => {
      if (event.source !== window) return;
      const data = event.data || {};
      if (data.source !== "igav") return;
      if (data.type === "blocked") {
        incrementBlocked();
      } else if (data.type === "ready") {
        sendState();
      }
    });
  };

  const setupStorageListener = () => {
    try {
      api.storage.onChanged.addListener((changes, area) => {
        if (area !== "local" || !changes[STORAGE_ENABLED]) return;
        currentEnabled = changes[STORAGE_ENABLED].newValue !== false;
        sendState();
      });
    } catch (_e) {
      // Ignore storage listener errors.
    }
  };

  const injectScript = (path) => {
    const script = document.createElement("script");
    script.src = api.runtime.getURL(path);
    script.async = false;
    script.onload = () => script.remove();
    script.onerror = () => script.remove();
    (document.head || document.documentElement).appendChild(script);
  };

  setupMessageListener();
  setupStorageListener();

  // MV3 registers inject.js directly as a MAIN world content script, so only
  // MV2 (Firefox) needs the script tag. Inject synchronously at
  // document_start, without waiting for storage, so the interceptor patches
  // fetch/XHR before page code captures the originals.
  let manifestVersion = 3;
  try {
    manifestVersion = api.runtime.getManifest().manifest_version;
  } catch (_e) {
    // Assume MV3 and rely on the MAIN world registration.
  }
  if (manifestVersion === 2) {
    // async=false keeps execution order: guard first, then the interceptor
    // that installs it on WhatsApp Web.
    injectScript("shared/whatsapp-guard.js");
    injectScript("shared/tiktok-guard.js");
    injectScript("shared/messenger-guard.js");
    injectScript("shared/inject.js");
  }

  getStorage().then((current) => {
    currentEnabled = current[STORAGE_ENABLED] !== false;
    sendState();
  });
})();
