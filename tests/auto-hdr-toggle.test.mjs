import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

// Exercise the real Content callback and launch path, without loading Steam's UI.
// Only expose entrypoints in the in-memory test build; production exports stay intact.
const source = readFileSync(new URL("../src/index.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(`${source}
  export const toggleTest = {
    Content, refreshRuntimeHdrSettings, applyCachedHdrForLaunch,
    handleAppLifetimeNotification, stopSteamLaunchRuntime, pcgwLaunchCache, pollHdrRunningApps, finishSteamLaunchAction,
    resolveSteamLaunchIdentity, getHdrAllSteamLibraryIds,
    getHdrMiniBadgeAppId, getHdrInfoForApp,
    getFrontendHdrInfoForApp, getSteamSettingSetter,
    renderHdrMiniBadge,
    beginSteamLaunchCycle, readInstalledSteamGames,
    beginHdrCacheClear: typeof beginHdrCacheClear === "function"
      ? beginHdrCacheClear
      : () => pcgwLaunchCache.clear(),
    miniBadgeToast: {
      reset({ gamepadUiActive, networkActive, total, targetIds, queue, queueRunning }) {
        hdrMiniBadgeGamepadUiActive = gamepadUiActive;
        hdrMiniBadgeNotifyNetworkActive = networkActive;
        hdrMiniBadgeNotifyTotal = total;
        hdrMiniBadgeNotifyStartShown = false;
        hdrMiniBadgeTargetIds.clear();
        for (const appid of targetIds) hdrMiniBadgeTargetIds.add(appid);
        hdrMiniBadgeQueue.length = 0;
        hdrMiniBadgeQueue.push(...queue);
        hdrMiniBadgeQueueRunning = queueRunning;
        hdrMiniBadgeQueuedIds.clear();
        hdrMiniBadgeCompletedIds.clear();
      },
      setWorkerState(queue, queueRunning) {
        hdrMiniBadgeQueue.length = 0;
        hdrMiniBadgeQueue.push(...queue);
        hdrMiniBadgeQueueRunning = queueRunning;
      },
      setNetworkActive(active) {
        hdrMiniBadgeNotifyNetworkActive = active;
      },
      show: showHdrMiniBadgeLoadingToast,
      update: updateHdrMiniBadgeProgress,
      queueApp: queueHdrMiniBadgeApp,
      startUiModeTracking: startHdrMiniBadgeUiModeTracking,
      stopRuntime: stopHdrMiniBadgeRuntime,
      setTargetsInitialized(value) {
        hdrMiniBadgeTargetsInitialized = value;
      },
      notifyLibrary() {
        hdrMiniBadgeLibrarySubscriber?.();
      },
      state(appid) {
        return {
          cached: pcgwLaunchCache.has(appid),
          completed: hdrMiniBadgeCompletedIds.has(appid),
          queued: hdrMiniBadgeQueuedIds.has(appid),
          queueRunning: hdrMiniBadgeQueueRunning,
          networkActive: hdrMiniBadgeNotifyNetworkActive,
          notifyTotal: hdrMiniBadgeNotifyTotal,
        };
      },
    },
    miniBadgeWatchdog: {
      attach: attachHdrMiniBadgeObserver,
      setDocument(doc) {
        (globalThis as any).g_PopupManager = {
          GetPopups: () => [{
            m_strName: "SP Test",
            m_popup: { document: doc },
          }],
        };
      },
    },
  };
`, {
  fileName: "index.tsx",
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    jsx: ts.JsxEmit.ReactJSX,
  },
}).outputText;

const flush = () => new Promise(setImmediate);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function findToggle(node, title) {
  if (!node || typeof node !== "object") return undefined;
  if (node.props?.title === title) return node.props;
  const children = [node.props?.children].flat();
  return children.map((child) => findToggle(child, title)).find(Boolean);
}

function createHarness(initialEnabled, initialRuntimeRead, options = {}) {
  let persisted = {
    auto_hdr_enabled: initialEnabled,
    restore_previous_hdr_state: options.restorePrevious ?? true,
    mini_badges_enabled: true,
    mini_badges_library_enabled: false,
    mini_badges_home_enabled: true,
    override_appids: options.overrideAppIds ?? [],
  };
  const initialSettings = { ...persisted };
  const saves = [];
  const hdrWrites = [];
  const toasts = [];
  const toastMessages = [];
  const domQueries = [];
  const cacheOnlyCalls = [];
  const cacheOnlyArgs = [];
  const networkCalls = [];
  const networkArgs = [];
  let uiModeHandler;
  let uiModeUnregisters = 0;
  let reads = 0;
  let slots = [];
  let cursor = 0;
  let effects = [];
  let cleanups = [];
  const mutationObservers = [];
  const intervals = new Map();
  const hdrTimeouts = new Map();
  let nextTimerId = 1;
  let writeBehavior;
  let settingsBehavior;

  const react = {
    useState(initial) {
      const slot = cursor++;
      const mountedSlots = slots;
      if (!(slot in mountedSlots)) {
        mountedSlots[slot] = typeof initial === "function" ? initial() : initial;
      }
      return [mountedSlots[slot], (value) => {
        mountedSlots[slot] = typeof value === "function" ? value(mountedSlots[slot]) : value;
      }];
    },
    useEffect(effect, deps) {
      const slot = cursor++;
      assert.deepEqual(Array.from(deps), [], "Content currently has a mount-only effect");
      if (!(slot in slots)) {
        slots[slot] = true;
        effects.push(effect);
      }
    },
  };
  const jsx = (type, props) => ({ type, props });
  const imports = {
    react,
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-dom": {},
    "react-icons/fa": {},
    "@decky/ui": {
      DialogButton: { render: () => ({ type: "button" }) },
      staticClasses: { Title: "title" },
    },
    "@decky/api": {
      definePlugin: (factory) => factory,
      routerHook: {
        addPatch: () => ({}),
        removePatch() {},
      },
      toaster: {
        toast: (message) => {
          toastMessages.push(message);
          toasts.push(message.body);
          return { data: message, dismiss() {} };
        },
      },
      callable: (name) => (...args) => {
        if (name === "get_cached_hdr_info") {
          const [appid] = args;
          cacheOnlyCalls.push(appid);
          cacheOnlyArgs.push(args);
          if (options.cacheOnlyError) {
            return Promise.reject(options.cacheOnlyError);
          }
          if (options.cacheOnlyDeferred) {
            return options.cacheOnlyDeferred.promise;
          }
          return Promise.resolve(options.persistentCache?.[appid] ?? null);
        }
        if (name === "get_hdr_info") {
          networkCalls.push(args[0]);
          networkArgs.push(args);
          if (options.networkDeferred) {
            return options.networkDeferred.promise;
          }
          if (options.networkResult) {
            return Promise.resolve(options.networkResult);
          }
          return Promise.reject(new Error("network lookup forbidden on launch path"));
        }
        if (name === "get_settings") {
          reads += 1;
          if (settingsBehavior) return settingsBehavior({ ...persisted });
          if (reads === 2 && options.restoreReadDeferred) return options.restoreReadDeferred.promise;
          return reads === 1 && initialRuntimeRead
            ? initialRuntimeRead.promise
            : Promise.resolve({ ...persisted });
        }
        if (name === "set_auto_hdr_enabled") {
          const pending = deferred();
          const [enabled] = args;
          saves.push({
            enabled,
            resolve() {
              persisted = { ...persisted, auto_hdr_enabled: enabled };
              pending.resolve({ ...persisted });
            },
            reject() { pending.reject(new Error("settings write failed")); },
          });
          return pending.promise;
        }
        const otherSetting = {
          set_restore_previous_hdr_state: "restore_previous_hdr_state",
          set_mini_badges_enabled: "mini_badges_enabled",
          set_mini_badges_library_enabled: "mini_badges_library_enabled",
          set_mini_badges_home_enabled: "mini_badges_home_enabled",
        }[name];
        if (otherSetting) {
          persisted = { ...persisted, [otherSetting]: args[0] };
          return Promise.resolve({ ...persisted });
        }
        assert.fail(`Unexpected RPC: ${name}`);
      },
    },
  };
  const steamClient = {
    Apps: {
      GetAllApps: () => Promise.resolve(options.allApps ?? []),
    },
    UI: {
      GetUIMode: () => Promise.resolve(options.uiMode ?? 4),
      RegisterForUIModeChanged: (handler) => {
        uiModeHandler = handler;
        return {
          unregister() {
            uiModeUnregisters += 1;
            uiModeHandler = undefined;
          },
        };
      },
    },
  };
  const currentSettingFactory = function currentSettingFactory() {
    // SteamClient.Settings.SetSetting clientSettings
  };
  const currentSettingModule = {
    qt(setting, enabled) {
      // SteamClient.Settings.SetSetting
      hdrWrites.push([setting, enabled]);
      const apply = () => { context.window.settingsStore.clientSettings.gamescope_hdr_enabled = enabled; };
      if (writeBehavior) return writeBehavior(enabled, apply);
      if (options.trackHdrState) apply();
    },
  };
  const webpackFactories =
    options.webpackFactories ?? {
      39828: currentSettingFactory,
    };
  const webpackModules =
    options.webpackModules ?? {
      39828: currentSettingModule,
    };
  const webpackRequire = (moduleId) => {
    options.webpackRequireCalls?.push(moduleId);
    if (!(moduleId in webpackModules)) {
      throw new Error(`Unknown module ${moduleId}`);
    }
    return webpackModules[moduleId];
  };
  webpackRequire.m = webpackFactories;
  class MutationObserver {
    constructor(callback) {
      this.callback = callback;
      mutationObservers.push(this);
    }
    observe() {}
    disconnect() {}
  }
  const context = {
    exports: {},
    require(name) {
      assert.ok(name in imports, `Unexpected import: ${name}`);
      return imports[name];
    },
    console: { log() {}, warn() {}, error() {} },
    document: {
      body: {},
      querySelectorAll: (selector) => {
        domQueries.push(selector);
        return [];
      },
    },
    MutationObserver,
    SteamClient: steamClient,
    window: {
      SteamClient: steamClient,
      appStore: options.appStore,
      location: { pathname: "/routes/library/home" },
      setInterval: (callback, delay) => {
        const id = nextTimerId++;
        intervals.set(id, { callback, delay });
        return id;
      },
      clearInterval: (id) => { intervals.delete(id); },
      // Only the HDR operation timeout is controlled; other timers run at once.
      setTimeout: (callback, delay) => {
        const id = nextTimerId++;
        if (delay === 5000) hdrTimeouts.set(id, callback);
        else callback();
        return id;
      },
      clearTimeout: (id) => { hdrTimeouts.delete(id); },
      settingsStore: { clientSettings: { gamescope_hdr_enabled: false } },
      webpackChunksteamui: {
        push([, , initialize]) {
          initialize(webpackRequire);
        },
      },
    },
  };
  if (options.scopeSetter) {
    imports["@decky/ui"].createVarMapping = (filter) =>
      new Map([options.scopeSetter].filter(filter).map((value) => ["scope", value]));
  }
  if (options.esm) {
    delete context.window.webpackChunksteamui;
    const mode = options.esm;
    const setter = currentSettingModule.qt;
    const otherSetter = function otherSetter(setting, enabled) {
      // SteamClient.Settings.SetSetting
      hdrWrites.push([setting, enabled]);
    };
    if (options.esmLogs) {
      context.console.error = (...args) => options.esmLogs.push(args.map(String).join(" "));
      context.console.warn = context.console.error;
    }
    if (mode === "direct" || mode === "direct-throws" || mode === "rejected") {
      context.window.settingsStore.GetClientSetting = (key) => {
        if (mode === "direct-throws") throw new Error("Direct lookup failed");
        return [false, (enabled) => {
          setter(key, enabled);
          if (mode === "rejected") return false;
        }];
      };
    }
    const originalRequire = context.require;
    context.require = (name) => {
      const value = originalRequire(name);
      if (name !== "@decky/ui") return value;
      return { ...value, createVarMapping: mode === "missing-api" ? undefined : (filter) => {
        if (mode === "scope-throws" || mode === "direct") throw new Error("Scope lookup failed");
        const candidates = mode === "missing" ? [] : mode === "ambiguous" ? [setter, otherSetter] : mode === "duplicate" ? [setter, setter] : [setter];
        return new Map(candidates.filter(filter).map((v, i) => [i, v]));
      }};
    };
  }
  vm.runInNewContext(compiled, context, { filename: "index.test.cjs" });
  const runtime = context.exports.toggleTest;
  runtime.pcgwLaunchCache.set("123", {
    appid: "123", hdr: "true", automatic_action: "enable", cached: true,
  });

  function render() {
    cursor = 0;
    return runtime.Content();
  }

  return {
    saves, toasts, toastMessages, domQueries, initialSettings, cacheOnlyCalls, cacheOnlyArgs, networkCalls, networkArgs, hdrWrites,
    get persisted() { return persisted; },
    initialize: () => runtime.refreshRuntimeHdrSettings(),
    async mount() {
      render();
      for (const effect of effects.splice(0)) cleanups.push(effect());
      await flush();
      assert.equal(findToggle(render(), "Automatic HDR switching").disabled, false);
    },
    unmount() {
      for (const cleanup of cleanups) cleanup?.();
      cleanups = [];
      slots = [];
    },
    change: (enabled) => findToggle(render(), "Automatic HDR switching").onChange(enabled),
    changeOther: (title, enabled) => findToggle(render(), title).onChange(enabled),
    otherValue: (title) => findToggle(render(), title).value,
    value: () => findToggle(render(), "Automatic HDR switching").value,
    clearLaunchCache: () => runtime.pcgwLaunchCache.clear(),
    setLaunchCache: (appid, info) => runtime.pcgwLaunchCache.set(appid, info),
    beginCacheClear: () => runtime.beginHdrCacheClear(),
    stopLaunchRuntime: () => runtime.stopSteamLaunchRuntime(),
    async pollRunningApps(ids) {
      context.window.SteamUIStore = ids === null ? undefined : { RunningApps: ids.map(appid => ({ appid })) };
      runtime.pollHdrRunningApps();
      await new Promise(resolve => setImmediate(resolve));
    },
    setWriteBehavior: (behavior) => { writeBehavior = behavior; },
    setSettingsBehavior: (behavior) => { settingsBehavior = behavior; },
    get hdrState() { return context.window.settingsStore.clientSettings.gamescope_hdr_enabled; },
    set hdrState(value) { context.window.settingsStore.clientSettings.gamescope_hdr_enabled = value; },
    writes: () => hdrWrites.map(([, enabled]) => enabled),
    pendingHdrTimeouts: () => hdrTimeouts.size,
    async expireHdrTimeouts() {
      const callbacks = [...hdrTimeouts.values()];
      hdrTimeouts.clear();
      for (const callback of callbacks) callback();
      await flush();
    },
    watchdogTimers: () => [...intervals.values()].filter(({ callback }) => callback.name === "pollHdrRunningApps"),
    setRunningApps: (value) => { context.window.SteamUIStore = { RunningApps: value }; },
    setSteamUiStore: (value) => { context.window.SteamUIStore = value; },
    async poll(ids, times = 1) {
      context.window.SteamUIStore = { RunningApps: ids.map((appid) => ({ appid })) };
      for (let i = 0; i < times; i++) {
        runtime.pollHdrRunningApps();
        await flush();
      }
    },
    async pollUnchanged(times = 1) {
      for (let i = 0; i < times; i++) {
        runtime.pollHdrRunningApps();
        await flush();
      }
    },
    endLaunchAction: () => runtime.finishSteamLaunchAction(),
    async lifetime(unAppID, bRunning) {
      runtime.handleAppLifetimeNotification({ unAppID, bRunning });
      await flush();
    },
    async launch(appid) {
      void runtime.applyCachedHdrForLaunch(appid);
      await flush();
    },
    miniBadgeToast: runtime.miniBadgeToast,
    miniBadgeWatchdog: {
      ...runtime.miniBadgeWatchdog,
      mutate(records) {
        mutationObservers.at(-1)?.callback(records);
      },
    },
    changeUiMode: (mode) => uiModeHandler?.(mode),
    uiModeUnregisters: () => uiModeUnregisters,
    loadPlugin: () => context.exports.default(),
    cachedLaunchInfo: (appid) => runtime.pcgwLaunchCache.get(appid),
    exitApp: async (appid) => {
      runtime.handleAppLifetimeNotification({ unAppID: Number(appid), bRunning: false });
      await flush();
    },
    async assertLaunch(enabled, appid = "123") {
      hdrWrites.length = 0;
      await runtime.applyCachedHdrForLaunch(appid);
      assert.deepEqual(hdrWrites, enabled ? [["gamescope_hdr_enabled", true]] : []);
    },
    async assertLaunchWrite(expected, appid = "123") {
      hdrWrites.length = 0;
      await runtime.applyCachedHdrForLaunch(appid);
      assert.deepEqual(
        hdrWrites,
        expected === null ? [] : [["gamescope_hdr_enabled", expected]]
      );
    },
    clearHdrWrites: () => { hdrWrites.length = 0; },
    runLaunch: (appid = "123") => runtime.applyCachedHdrForLaunch(appid),
    resolveLaunchIdentity: (gameId) => runtime.resolveSteamLaunchIdentity(gameId),
    getAllLibraryIds: () => runtime.getHdrAllSteamLibraryIds(),
    miniBadgeAppId: (src) => runtime.getHdrMiniBadgeAppId(src),
    lookupApp: (appid, gameName = "") => runtime.getHdrInfoForApp(appid, gameName),
    frontendInfo: (appid, gameName = "") => runtime.getFrontendHdrInfoForApp(appid, gameName),
    renderMiniBadge: (img, info) => runtime.renderHdrMiniBadge(img, info),
    settingSetter: () => runtime.getSteamSettingSetter(webpackRequire),
    startGame: async (gameId) => {
      runtime.beginSteamLaunchCycle([0, gameId]);
      await flush();
    },
    installedGames: () => runtime.readInstalledSteamGames(),
  };
}

async function ready(enabled) {
  const harness = createHarness(enabled);
  await harness.initialize();
  await harness.mount();
  return harness;
}

for (const initial of [false, true]) {
  test(`initial setting ${initial} governs launch without a toggle`, async () => {
    const h = await ready(initial);
    assert.equal(h.value(), initial);
    await h.assertLaunch(initial);
  });

  test(`toggle ${initial} -> ${!initial} affects launch before the save completes`, async () => {
    const h = await ready(initial);
    const change = h.change(!initial);
    assert.equal(h.value(), !initial);
    await h.assertLaunch(!initial);
    await flush();
    assert.equal(h.saves[0].enabled, !initial);
    h.saves[0].resolve();
    await change;
    h.unmount();
    await h.assertLaunch(!initial);
    await h.mount();
    assert.equal(h.value(), !initial);
    assert.deepEqual(h.persisted, { ...h.initialSettings, auto_hdr_enabled: !initial });
    assert.deepEqual(h.toasts, [
      !initial ? "Automatic HDR switching enabled" : "Automatic HDR switching disabled",
    ]);
  });

  test(`failed toggle from ${initial} restores UI and launch behavior`, async () => {
    const h = await ready(initial);
    const change = h.change(!initial);
    await h.assertLaunch(!initial);
    await flush();
    h.saves[0].reject();
    await change;
    assert.equal(h.value(), initial);
    await h.assertLaunch(initial);
    assert.deepEqual(h.persisted, h.initialSettings);
    assert.deepEqual(h.toasts, ["Could not save setting"]);
  });
}

test("rapid on/off keeps the latest choice while the older save completes", async () => {
  const h = await ready(false);
  const first = h.change(true);
  const last = h.change(false);
  await h.assertLaunch(false);
  await flush();
  h.saves[0].resolve();
  await first;
  await flush();
  assert.equal(h.value(), false);
  await h.assertLaunch(false);
  assert.deepEqual(h.saves.map((save) => save.enabled), [true, false]);
  h.saves[1].resolve();
  await last;
  assert.equal(h.value(), false);
  assert.equal(h.persisted.auto_hdr_enabled, false);
  await h.assertLaunch(false);
  assert.deepEqual(h.toasts, [
    "Automatic HDR switching enabled", "Automatic HDR switching disabled",
  ]);
});

for (const firstSucceeds of [false, true]) {
  test(`rapid on/off with last save failing rolls back to the confirmed value (${firstSucceeds})`, async () => {
    const h = await ready(false);
    const first = h.change(true);
    const last = h.change(false);
    await flush();
    h.saves[0][firstSucceeds ? "resolve" : "reject"]();
    await first;
    await flush();
    assert.equal(h.value(), false);
    await h.assertLaunch(false);
    h.saves[1].reject();
    await last;
    assert.equal(h.value(), firstSucceeds);
    assert.equal(h.persisted.auto_hdr_enabled, firstSucceeds);
    await h.assertLaunch(firstSucceeds);
  });
}

for (const readFails of [false, true]) {
  test(`late startup settings ${readFails ? "failure" : "response"} cannot undo a toggle`, async () => {
    const initialRead = deferred();
    const h = createHarness(false, initialRead);
    const initialization = h.initialize();
    await h.mount();
    const change = h.change(true);
    await flush();
    h.saves[0].resolve();
    await change;
    if (readFails) initialRead.reject(new Error("late settings read failure"));
    else initialRead.resolve(h.initialSettings);
    await initialization;
    assert.equal(h.value(), true);
    await h.assertLaunch(true);
  });
}

for (const saveSucceeds of [false, true]) {
  test(`reopened panel stays synchronized when a pending save ${saveSucceeds ? "succeeds" : "fails"}`, async () => {
    const h = await ready(false);
    const change = h.change(true);
    h.unmount();
    await h.mount();
    assert.equal(h.value(), true);
    await h.assertLaunch(true);
    h.saves[0][saveSucceeds ? "resolve" : "reject"]();
    await change;
    assert.equal(h.value(), saveSucceeds);
    await h.assertLaunch(saveSucceeds);
  });
}

for (const title of ["Restore previous HDR state", "Mini badges", "Library", "Home"]) {
  for (const initial of [false, true]) {
    test(`${title} response preserves the pending Auto HDR choice ${!initial}`, async () => {
      const h = await ready(initial);
      const otherValue = !h.otherValue(title);
      const change = h.change(!initial);
      await h.changeOther(title, otherValue);
      assert.equal(h.otherValue(title), otherValue);
      assert.equal(h.value(), !initial);
      await h.assertLaunch(!initial);
      await flush();
      h.saves[0].resolve();
      await change;
      assert.equal(h.otherValue(title), otherValue);
      assert.equal(h.value(), !initial);
      assert.equal(h.persisted.auto_hdr_enabled, !initial);
    });
  }
}

test("another setting response between queued Auto HDR saves cannot resurrect the older choice", async () => {
  const h = await ready(false);
  const first = h.change(true);
  const last = h.change(false);
  await flush();
  h.saves[0].resolve();
  // The backend has saved true, but the latest frontend choice is already false.
  await h.changeOther("Restore previous HDR state", false);
  await first;
  await flush();
  assert.equal(h.value(), false);
  assert.equal(h.otherValue("Restore previous HDR state"), false);
  await h.assertLaunch(false);
  h.saves[1].resolve();
  await last;
  assert.equal(h.value(), false);
  assert.equal(h.persisted.auto_hdr_enabled, false);
});

test("another successful setting save preserves a failed Auto HDR toggle's rollback", async () => {
  const h = await ready(false);
  const change = h.change(true);
  await flush();
  h.saves[0].reject();
  await change;
  await h.changeOther("Mini badges", false);
  assert.equal(h.value(), false);
  assert.equal(h.otherValue("Mini badges"), false);
  assert.equal(h.persisted.auto_hdr_enabled, false);
  await h.assertLaunch(false);
});

const nativePersistentInfo = {
  appid: "456",
  game: "Cached HDR Game",
  page: "Cached_HDR_Game",
  hdr: "true",
  source: "PCGamingWiki",
  cached: true,
  automatic_action: "enable",
};

const sdrPersistentInfo = {
  ...nativePersistentInfo,
  hdr: "false",
  automatic_action: "disable",
};

test("launch uses a persistent cache hit when the frontend map is empty", async () => {
  const h = createHarness(true, undefined, {
    persistentCache: { "456": nativePersistentInfo },
  });
  await h.initialize();
  h.clearLaunchCache();
  await h.assertLaunchWrite(true, "456");
  assert.deepEqual(h.cacheOnlyCalls, ["456"]);
  assert.deepEqual(h.networkCalls, []);
  assert.equal(h.cachedLaunchInfo("456")?.hdr, "true");
});

test("launch treats a persistent cache miss as SDR without a network lookup", async () => {
  const h = createHarness(true);
  await h.initialize();
  h.clearLaunchCache();
  await h.assertLaunchWrite(false, "456");
  assert.deepEqual(h.cacheOnlyCalls, ["456"]);
  assert.deepEqual(h.networkCalls, []);
});

test("launch treats a cache-only RPC failure as SDR without a network lookup", async () => {
  const h = createHarness(true, undefined, {
    cacheOnlyError: new Error("cache unavailable"),
  });
  await h.initialize();
  h.clearLaunchCache();
  await h.assertLaunchWrite(false, "456");
  assert.deepEqual(h.cacheOnlyCalls, ["456"]);
  assert.deepEqual(h.networkCalls, []);
});

test("launch keeps using a frontend cache hit without another backend request", async () => {
  const h = createHarness(true);
  await h.initialize();
  await h.assertLaunch(true, "123");
  assert.deepEqual(h.cacheOnlyCalls, []);
  assert.deepEqual(h.networkCalls, []);
});

test("disabled Auto HDR and unavailable AppIDs do not request any cache or network data", async () => {
  const disabled = createHarness(false);
  await disabled.initialize();
  disabled.clearLaunchCache();
  await disabled.assertLaunchWrite(null, "456");
  assert.deepEqual(disabled.cacheOnlyCalls, []);
  assert.deepEqual(disabled.networkCalls, []);

  const unavailable = createHarness(true);
  await unavailable.initialize();
  unavailable.clearLaunchCache();
  await unavailable.assertLaunchWrite(null, "-");
  assert.deepEqual(unavailable.cacheOnlyCalls, []);
  assert.deepEqual(unavailable.networkCalls, []);
});

test("override still reverses a persistent HDR cache decision", async () => {
  const h = createHarness(true, undefined, {
    overrideAppIds: ["456"],
    persistentCache: { "456": nativePersistentInfo },
  });
  await h.initialize();
  h.clearLaunchCache();
  await h.assertLaunchWrite(false, "456");
  assert.deepEqual(h.cacheOnlyCalls, ["456"]);
  assert.deepEqual(h.networkCalls, []);
});

test("override can enable HDR from a persistent SDR cache decision", async () => {
  const h = createHarness(true, undefined, {
    overrideAppIds: ["456"],
    persistentCache: { "456": sdrPersistentInfo },
  });
  await h.initialize();
  h.clearLaunchCache();
  await h.assertLaunchWrite(true, "456");
  assert.deepEqual(h.cacheOnlyCalls, ["456"]);
  assert.deepEqual(h.networkCalls, []);
});

test("game exit while the persistent cache RPC is pending cancels the HDR change", async () => {
  const cacheRead = deferred();
  const h = createHarness(true, undefined, { cacheOnlyDeferred: cacheRead });
  await h.initialize();
  h.clearLaunchCache();
  const launch = h.assertLaunchWrite(null, "456");
  await flush();
  await h.exitApp("456");
  cacheRead.resolve(nativePersistentInfo);
  await launch;
  assert.equal(h.cachedLaunchInfo("456"), undefined);
  assert.deepEqual(h.networkCalls, []);
});

test("disabling Auto HDR while the persistent cache RPC is pending cancels the HDR change", async () => {
  const cacheRead = deferred();
  const h = createHarness(true, undefined, { cacheOnlyDeferred: cacheRead });
  await h.initialize();
  await h.mount();
  h.clearLaunchCache();
  const launch = h.assertLaunchWrite(null, "456");
  await flush();
  const disable = h.change(false);
  cacheRead.resolve(nativePersistentInfo);
  await launch;
  assert.equal(h.cachedLaunchInfo("456"), undefined);
  await flush();
  h.saves[0].resolve();
  await disable;
  assert.deepEqual(h.networkCalls, []);
});

test("clearing the cache while its launch RPC is pending rejects the stale result", async () => {
  const cacheRead = deferred();
  const h = createHarness(true, undefined, { cacheOnlyDeferred: cacheRead });
  await h.initialize();
  h.clearLaunchCache();
  const launch = h.assertLaunchWrite(false, "456");
  await flush();
  h.beginCacheClear();
  cacheRead.resolve(nativePersistentInfo);
  await launch;
  assert.equal(h.cachedLaunchInfo("456"), undefined);
  assert.deepEqual(h.networkCalls, []);
});

test("persistent cache launch creates one restore context and restores the previous HDR state", async () => {
  const h = createHarness(true, undefined, {
    persistentCache: { "456": nativePersistentInfo },
  });
  await h.initialize();
  h.clearLaunchCache();
  await h.assertLaunchWrite(true, "456");
  await h.exitApp("456");
  assert.deepEqual(h.hdrWrites, [
    ["gamescope_hdr_enabled", true],
    ["gamescope_hdr_enabled", false],
  ]);
  await h.exitApp("456");
  assert.equal(h.hdrWrites.length, 2);
});

test("plugin unload while the persistent cache RPC is pending cancels the HDR change", async () => {
  const cacheRead = deferred();
  const h = createHarness(true, undefined, { cacheOnlyDeferred: cacheRead });
  await h.initialize();
  h.clearLaunchCache();
  const launch = h.runLaunch("456");
  await flush();
  h.stopLaunchRuntime();
  cacheRead.resolve(nativePersistentInfo);
  await launch;
  assert.deepEqual(h.hdrWrites, []);
  assert.equal(h.cachedLaunchInfo("456"), undefined);
});

test("a newer launch for the same AppID supersedes a pending cache lookup", async () => {
  const cacheRead = deferred();
  const h = createHarness(true, undefined, { cacheOnlyDeferred: cacheRead });
  await h.initialize();
  h.clearLaunchCache();
  h.clearHdrWrites();
  const first = h.runLaunch("456");
  const second = h.runLaunch("456");
  await flush();
  cacheRead.resolve(nativePersistentInfo);
  await Promise.all([first, second]);
  assert.deepEqual(h.cacheOnlyCalls, ["456", "456"]);
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled", true]]);
});

test("a frontend cache entry completed during the local RPC is used immediately", async () => {
  const cacheRead = deferred();
  const h = createHarness(true, undefined, { cacheOnlyDeferred: cacheRead });
  await h.initialize();
  h.clearLaunchCache();
  h.clearHdrWrites();
  const launch = h.runLaunch("456");
  await flush();
  h.setLaunchCache("456", nativePersistentInfo);
  cacheRead.resolve(null);
  await launch;
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled", true]]);
  assert.deepEqual(h.networkCalls, []);
});

const nonSteamOverview = {
  appid: 3380832300,
  display_name: "Gigapocalypse",
  app_type: 1073741824,
  canonicalAppType: 1,
  m_gameid: "14520564161794015232",
  local_per_client_data: { installed: true },
};

function appStoreWith(...apps) {
  const store = {
    overviewCalls: 0,
    allApps: apps,
    GetAppOverviewByAppID(appid) {
      store.overviewCalls += 1;
      return apps.find((app) => app.appid === appid);
    },
  };
  return store;
}

test("verified Non-Steam GameID resolves to its shortcut AppID and title", () => {
  const h = createHarness(true, undefined, {
    appStore: appStoreWith(nonSteamOverview),
  });

  assert.deepEqual({ ...h.resolveLaunchIdentity(nonSteamOverview.m_gameid) }, {
    appid: "3380832300",
    gameName: "Gigapocalypse",
    nonSteam: true,
  });
});

test("Non-Steam GameID is rejected without a matching shortcut overview", () => {
  const absent = createHarness(true, undefined, {
    appStore: appStoreWith(),
  });
  assert.equal(absent.resolveLaunchIdentity(nonSteamOverview.m_gameid), null);

  const mismatched = createHarness(true, undefined, {
    appStore: appStoreWith({
      ...nonSteamOverview,
      m_gameid: "14520564161794015233",
    }),
  });
  assert.equal(mismatched.resolveLaunchIdentity(nonSteamOverview.m_gameid), null);
});

test("numeric m_gameid metadata is compared without string precision loss", () => {
  const h = createHarness(true, undefined, {
    appStore: appStoreWith({
      ...nonSteamOverview,
      m_gameid: Number(nonSteamOverview.m_gameid),
    }),
  });

  assert.equal(
    h.resolveLaunchIdentity(nonSteamOverview.m_gameid)?.appid,
    "3380832300",
  );
});

test("a numeric AppID alone is not classified as Non-Steam", () => {
  const h = createHarness(true, undefined, {
    appStore: appStoreWith(),
  });

  assert.deepEqual({ ...h.resolveLaunchIdentity("3380832300") }, {
    appid: "3380832300",
    gameName: "",
    nonSteam: false,
  });
});

test("Non-Steam metadata lookup sends the verified shortcut title", async () => {
  const result = {
    appid: "3380832300",
    game: "Gigapocalypse",
    page: "Gigapocalypse",
    hdr: "false",
    non_steam: true,
    cached: false,
    automatic_action: "disable",
  };
  const h = createHarness(true, undefined, {
    appStore: appStoreWith(nonSteamOverview),
    networkResult: result,
  });

  assert.equal(await h.lookupApp("3380832300"), result);
  assert.deepEqual(h.networkArgs, [["3380832300", "Gigapocalypse"]]);
});

test("known Non-Steam title does not depend on a second AppStore lookup", async () => {
  const result = {
    appid: "3380832300",
    game: "Gigapocalypse",
    page: "Gigapocalypse",
    hdr: "false",
    non_steam: true,
    cached: false,
    automatic_action: "disable",
  };
  const h = createHarness(true, undefined, {
    appStore: appStoreWith(),
    networkResult: result,
  });

  await h.lookupApp("3380832300", "Gigapocalypse");
  assert.deepEqual(h.networkArgs, [["3380832300", "Gigapocalypse"]]);
});

test("Non-Steam shortcut without a title never enters the Steam AppID lookup", async () => {
  const h = createHarness(true, undefined, {
    appStore: appStoreWith({
      ...nonSteamOverview,
      display_name: "   ",
    }),
  });

  await assert.rejects(
    h.lookupApp("3380832300"),
    /Non-Steam title unavailable/,
  );
  assert.deepEqual(h.networkCalls, []);
});

test("Non-Steam START uses the shortcut cache key and restores on lifetime end", async () => {
  const info = {
    ...nativePersistentInfo,
    appid: "3380832300",
    game: "Gigapocalypse",
    page: "Gigapocalypse",
    non_steam: true,
  };
  const h = createHarness(true, undefined, {
    appStore: appStoreWith(nonSteamOverview),
    persistentCache: { "3380832300": info },
  });
  await h.initialize();
  h.clearLaunchCache();

  await h.startGame(nonSteamOverview.m_gameid);
  assert.deepEqual(h.cacheOnlyCalls, ["3380832300"]);
  assert.deepEqual(h.cacheOnlyArgs, [["3380832300", "Gigapocalypse"]]);
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled", true]]);

  await h.exitApp("3380832300");
  assert.deepEqual(h.hdrWrites, [
    ["gamescope_hdr_enabled", true],
    ["gamescope_hdr_enabled", false],
  ]);
});

test("Non-Steam START rejects an untyped legacy frontend cache entry", async () => {
  const info = {
    ...nativePersistentInfo,
    appid: "3380832300",
    game: "Gigapocalypse",
    page: "Gigapocalypse",
    non_steam: true,
    lookup_title: "Gigapocalypse",
  };
  const h = createHarness(true, undefined, {
    appStore: appStoreWith(nonSteamOverview),
    persistentCache: { "3380832300": info },
  });
  await h.initialize();
  h.setLaunchCache("3380832300", {
    ...sdrPersistentInfo,
    appid: "3380832300",
  });

  await h.startGame(nonSteamOverview.m_gameid);
  assert.deepEqual(h.cacheOnlyArgs, [["3380832300", "Gigapocalypse"]]);
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled", true]]);
});

test("Non-Steam START applies the shortcut override", async () => {
  const info = {
    ...nativePersistentInfo,
    appid: "3380832300",
    game: "Gigapocalypse",
    page: "Gigapocalypse",
    non_steam: true,
  };
  const h = createHarness(true, undefined, {
    appStore: appStoreWith(nonSteamOverview),
    overrideAppIds: ["3380832300"],
    persistentCache: { "3380832300": info },
  });
  await h.initialize();
  h.clearLaunchCache();

  await h.startGame(nonSteamOverview.m_gameid);
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled", false]]);
});

test("numeric Non-Steam GameID preserves its exact integer identity", async () => {
  const info = {
    ...nativePersistentInfo,
    appid: "3380832300",
    non_steam: true,
  };
  const h = createHarness(true, undefined, {
    appStore: appStoreWith(nonSteamOverview),
    persistentCache: { "3380832300": info },
  });
  await h.initialize();
  h.clearLaunchCache();

  await h.startGame(Number(nonSteamOverview.m_gameid));
  assert.deepEqual(h.cacheOnlyCalls, ["3380832300"]);
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled", true]]);
});

test("existing Steam START behavior is retained for other app types", async () => {
  const overview = {
    appid: 999,
    display_name: "Existing application",
    app_type: 8,
  };
  const info = {
    ...nativePersistentInfo,
    appid: "999",
  };
  const h = createHarness(true, undefined, {
    appStore: appStoreWith(overview),
    persistentCache: { "999": info },
  });
  await h.initialize();
  h.clearLaunchCache();

  await h.startGame("999");
  assert.deepEqual(h.cacheOnlyCalls, ["999"]);
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled", true]]);
});

test("current Steam settings module is discovered and applies regular launch HDR", async () => {
  const info = {
    ...nativePersistentInfo,
    appid: "3669870",
  };
  const h = createHarness(true, undefined, {
    appStore: appStoreWith({
      appid: 3669870,
      display_name: "CONTROL Resonant",
      app_type: 1,
    }),
    persistentCache: { "3669870": info },
  });
  await h.initialize();
  h.clearLaunchCache();

  await h.startGame("3669870");

  assert.deepEqual(h.cacheOnlyCalls, ["3669870"]);
  assert.deepEqual(h.hdrWrites, [
    ["gamescope_hdr_enabled", true],
  ]);
});

test("ambiguous Steam settings setter discovery fails closed", () => {
  const factoryA = function factoryA() {
    // SteamClient.Settings.SetSetting clientSettings
  };
  const factoryB = function factoryB() {
    // SteamClient.Settings.SetSetting clientSettings
  };
  const setterA = function setterA(setting, value) {
    // SteamClient.Settings.SetSetting
    return [setting, value];
  };
  const setterB = function setterB(setting, value) {
    // SteamClient.Settings.SetSetting
    return [setting, value];
  };
  const h = createHarness(true, undefined, {
    webpackFactories: { 1: factoryA, 2: factoryB },
    webpackModules: {
      1: { setterA },
      2: { setterB },
    },
  });

  assert.equal(h.settingSetter(), null);
});

test("missing legacy Steam module is not required during setter discovery", () => {
  const requireCalls = [];
  const h = createHarness(true, undefined, {
    webpackRequireCalls: requireCalls,
  });

  assert.equal(typeof h.settingSetter(), "function");
  assert.deepEqual(requireCalls, ["39828"]);
});

test("verified legacy Steam setter remains preferred when available", () => {
  const writes = [];
  const legacyFactory = function legacyFactory() {};
  const currentFactory = function currentFactory() {
    // SteamClient.Settings.SetSetting clientSettings
  };
  const h = createHarness(true, undefined, {
    webpackFactories: {
      33867: legacyFactory,
      39828: currentFactory,
    },
    webpackModules: {
      33867: {
        qt(setting, enabled) {
          writes.push([setting, enabled]);
        },
      },
      39828: {
        qt(setting, enabled) {
          // SteamClient.Settings.SetSetting
          return [setting, enabled];
        },
      },
    },
  });

  const setter = h.settingSetter();
  setter("gamescope_hdr_enabled", true);
  assert.deepEqual(writes, [
    ["gamescope_hdr_enabled", true],
  ]);
});

test("regular mini-badge cache reads avoid synchronous AppStore lookups", () => {
  const appStore = appStoreWith({
    appid: 391220,
    display_name: "Rise of the Tomb Raider",
    app_type: 1,
  });
  const h = createHarness(true, undefined, {
    appStore,
  });
  h.setLaunchCache("391220", {
    ...nativePersistentInfo,
    appid: "391220",
  });

  for (let index = 0; index < 1000; index += 1) {
    assert.equal(
      h.frontendInfo("391220")?.hdr,
      "true",
    );
  }

  assert.equal(appStore.overviewCalls, 0);
});

test("identical mini badges avoid layout reads and duplicate DOM writes", () => {
  const h = createHarness(true);
  let computedStyleCalls = 0;
  let appendCalls = 0;
  const badges = [];
  const classes = new Set();
  const makeElement = () => ({
    className: "",
    dataset: {},
    style: {},
    parentElement: null,
    appendChild() {},
    remove() {
      const index = badges.indexOf(this);
      if (index >= 0) badges.splice(index, 1);
    },
  });
  const doc = {
    defaultView: {
      getComputedStyle() {
        computedStyleCalls += 1;
        return { position: "static" };
      },
    },
    createElement: makeElement,
  };
  const parent = {
    ownerDocument: doc,
    style: {},
    classList: {
      add(value) { classes.add(value); },
      remove(value) { classes.delete(value); },
    },
    querySelector(selector) {
      return selector === ".decky-hdr-mini-badge"
        ? badges[0] ?? null
        : null;
    },
    querySelectorAll(selector) {
      return selector === ".decky-hdr-mini-badge"
        ? [...badges]
        : [];
    },
    appendChild(node) {
      appendCalls += 1;
      node.parentElement = parent;
      badges.push(node);
    },
  };
  const img = {
    isConnected: true,
    parentElement: parent,
  };
  const info = {
    appid: "391220",
    hdr: "true",
    source: "PCGamingWiki",
  };

  h.renderMiniBadge(img, info);
  h.renderMiniBadge(img, info);

  assert.equal(computedStyleCalls, 0);
  assert.equal(appendCalls, 1);
  assert.equal(badges.length, 1);
  assert.equal(
    classes.has("decky-hdr-mini-badge-host"),
    true,
  );

  doc.querySelectorAll = (selector) =>
    selector === ".decky-hdr-mini-badge"
      ? [...badges]
      : [];
  h.miniBadgeWatchdog.setDocument(doc);
  h.miniBadgeToast.stopRuntime();

  assert.equal(badges.length, 0);
  assert.equal(
    classes.has("decky-hdr-mini-badge-host"),
    false,
  );
});

test("unchanged installed-library notifications do not trigger full image scans", async () => {
  const h = createHarness(true);
  h.loadPlugin();
  await flush();
  h.miniBadgeToast.setTargetsInitialized(true);
  const scansBefore = h.domQueries.filter(
    (selector) => selector === "img"
  ).length;

  h.miniBadgeToast.notifyLibrary();
  await flush();

  assert.equal(
    h.domQueries.filter(
      (selector) => selector === "img"
    ).length,
    scansBefore,
  );
});

test("an unresolved first START still blocks later START events in the same cycle", async () => {
  const h = createHarness(true, undefined, {
    appStore: appStoreWith(),
    persistentCache: { "123": nativePersistentInfo },
  });
  await h.initialize();
  h.clearLaunchCache();

  await h.startGame("14520564161794015232");
  await h.startGame("123");
  assert.deepEqual(h.cacheOnlyCalls, []);
  assert.deepEqual(h.hdrWrites, []);
});

test("installed library includes regular and Non-Steam games but excludes tools", () => {
  const regular = {
    appid: 391220,
    display_name: "Rise of the Tomb Raider",
    app_type: 1,
    local_per_client_data: { installed: true },
  };
  const tool = {
    appid: 999,
    display_name: "Tool",
    app_type: 2,
    local_per_client_data: { installed: true },
  };
  const h = createHarness(true, undefined, {
    appStore: appStoreWith(regular, nonSteamOverview, tool),
  });

  assert.deepEqual(
    h.installedGames().map((game) => ({ ...game })),
    [
      { appid: 3380832300, name: "Gigapocalypse", nonSteam: true },
      { appid: 391220, name: "Rise of the Tomb Raider", nonSteam: false },
    ],
  );
});

test("full library discovery merges regular Steam games and Non-Steam shortcuts", async () => {
  const regular = {
    appid: 391220,
    display_name: "Rise of the Tomb Raider",
    app_type: 1,
  };
  const tool = {
    appid: 999,
    display_name: "Tool",
    app_type: 2,
  };
  const h = createHarness(true, undefined, {
    allApps: [regular, tool],
    appStore: appStoreWith(regular, nonSteamOverview, tool),
  });

  assert.deepEqual(
    new Set(await h.getAllLibraryIds()),
    new Set(["391220", "3380832300"]),
  );
});

test("mini-badge extraction recognizes Non-Steam portrait artwork", () => {
  const h = createHarness(true, undefined, {
    appStore: appStoreWith(nonSteamOverview),
  });
  assert.equal(
    h.miniBadgeAppId(
      "file:///home/deck/.local/share/Steam/userdata/1/config/grid/3380832300p.png?mtime=1",
    ),
    "3380832300",
  );
  assert.equal(
    h.miniBadgeAppId(
      "file:///home/deck/.local/share/Steam/userdata/1/config/grid/3380832300_hero.png",
    ),
    null,
  );
  assert.equal(
    h.miniBadgeAppId("https://example.test/wallpapers/1080p.jpg"),
    null,
  );

  const regular = createHarness(true, undefined, {
    appStore: appStoreWith({
      ...nonSteamOverview,
      appid: 391220,
      app_type: 1,
    }),
  });
  assert.equal(
    regular.miniBadgeAppId(
      "https://steamloopback.host/customimages/391220p.png",
    ),
    null,
  );
});

test("mini-badge queue skips an untitled Non-Steam shortcut without a Steam lookup", async () => {
  const h = createHarness(true, undefined, {
    appStore: appStoreWith({
      ...nonSteamOverview,
      display_name: "",
    }),
  });
  h.miniBadgeToast.reset({
    gamepadUiActive: true,
    networkActive: false,
    total: 1,
    targetIds: ["3380832300"],
    queue: [],
    queueRunning: false,
  });

  h.miniBadgeToast.queueApp("3380832300");
  await flush();

  assert.deepEqual(h.networkCalls, []);
  assert.equal(h.miniBadgeToast.state("3380832300").completed, false);
});

test("mini-badge preload shows fixed start and completion toasts only at worker completion", () => {
  const h = createHarness(true);
  h.miniBadgeToast.reset({
    gamepadUiActive: true,
    networkActive: true,
    total: 3,
    targetIds: ["1", "2", "3"],
    queue: ["2", "3"],
    queueRunning: true,
  });

  h.miniBadgeToast.update();
  h.miniBadgeToast.update();
  h.miniBadgeToast.setWorkerState(["3"], false);
  h.miniBadgeToast.update();
  h.miniBadgeToast.setWorkerState([], true);
  h.miniBadgeToast.update();
  assert.deepEqual(h.toastMessages.map(({ body, duration }) => ({ body, duration })), [
    { body: "Loading HDR data for 3 games", duration: 5000 },
  ]);

  h.miniBadgeToast.setWorkerState([], false);
  h.miniBadgeToast.update();
  assert.deepEqual(h.toastMessages.map(({ body, duration }) => ({ body, duration })), [
    { body: "Loading HDR data for 3 games", duration: 5000 },
    { body: "HDR data loaded for 3 games", duration: 4500 },
  ]);
});

test("mini-badge preload remains toast-free in Desktop Mode", () => {
  const h = createHarness(true);
  h.miniBadgeToast.reset({
    gamepadUiActive: false,
    networkActive: true,
    total: 2,
    targetIds: ["1", "2"],
    queue: ["2"],
    queueRunning: true,
  });

  h.miniBadgeToast.update();
  h.miniBadgeToast.setWorkerState([], false);
  h.miniBadgeToast.update();
  assert.deepEqual(h.toastMessages, []);
});

test("cache-only mini-badge queue work does not show network progress toasts", async () => {
  const h = createHarness(true, undefined, {
    networkResult: {
      appid: "1",
      hdr: "true",
      automatic_action: "enable",
      cached: true,
    },
  });
  h.miniBadgeToast.reset({
    gamepadUiActive: true,
    networkActive: false,
    total: 1,
    targetIds: ["1"],
    queue: [],
    queueRunning: false,
  });

  h.miniBadgeToast.queueApp("1");
  await flush();
  assert.deepEqual(h.toastMessages, []);
  assert.deepEqual(h.networkCalls, ["1"]);
});

test("mini-badge network queue work drives the start and completion toasts", async () => {
  const h = createHarness(true, undefined, {
    networkResult: {
      appid: "1",
      hdr: "true",
      automatic_action: "enable",
      cached: false,
    },
  });
  h.miniBadgeToast.reset({
    gamepadUiActive: true,
    networkActive: false,
    total: 1,
    targetIds: ["1"],
    queue: [],
    queueRunning: false,
  });

  h.miniBadgeToast.queueApp("1");
  await flush();
  assert.deepEqual(h.toasts, [
    "Loading HDR data for 1 game",
    "HDR data loaded for 1 game",
  ]);
  assert.deepEqual(h.networkCalls, ["1"]);
});

test("stopping mini-badge runtime invalidates a pending queue lookup", async () => {
  const network = deferred();
  const h = createHarness(true, undefined, { networkDeferred: network });
  h.miniBadgeToast.reset({
    gamepadUiActive: true,
    networkActive: false,
    total: 1,
    targetIds: ["1"],
    queue: [],
    queueRunning: false,
  });

  h.miniBadgeToast.queueApp("1");
  await flush();
  assert.deepEqual(h.networkCalls, ["1"]);

  h.miniBadgeToast.stopRuntime();
  const toastCountAfterStop = h.toastMessages.length;
  network.resolve({
    appid: "1",
    hdr: "true",
    automatic_action: "enable",
    cached: false,
  });
  await flush();

  assert.deepEqual({ ...h.miniBadgeToast.state("1") }, {
    cached: false,
    completed: false,
    queued: false,
    queueRunning: false,
    networkActive: false,
    notifyTotal: 0,
  });
  assert.equal(h.domQueries.includes("img"), false);
  assert.equal(h.toastMessages.length, toastCountAfterStop);
});

test("mini-badge watchdog does not rescan the same observed document", () => {
  const h = createHarness(true);
  const queries = [];
  const doc = {
    body: {},
    querySelectorAll(selector) {
      queries.push(selector);
      return [];
    },
  };

  h.miniBadgeWatchdog.setDocument(doc);
  h.miniBadgeWatchdog.attach(true);
  h.miniBadgeWatchdog.attach();

  assert.equal(queries.filter((selector) => selector === "img").length, 1);
});

test("mini-badge watchdog scans a replacement popup document", () => {
  const h = createHarness(true);
  const documents = [[], []].map((queries) => ({
    body: {},
    queries,
    querySelectorAll(selector) {
      queries.push(selector);
      return [];
    },
  }));

  h.miniBadgeWatchdog.setDocument(documents[0]);
  h.miniBadgeWatchdog.attach(true);
  h.miniBadgeWatchdog.setDocument(documents[1]);
  h.miniBadgeWatchdog.attach();

  assert.deepEqual(
    documents.map(({ queries }) => queries.filter((selector) => selector === "img").length),
    [1, 1],
  );
});

test("mini-badge observer still handles added images and src changes", async () => {
  const h = createHarness(true, undefined, {
    networkResult: {
      appid: "1",
      hdr: "true",
      automatic_action: "enable",
      cached: true,
    },
  });
  h.miniBadgeToast.reset({
    gamepadUiActive: true,
    networkActive: false,
    total: 2,
    targetIds: ["1", "2"],
    queue: [],
    queueRunning: false,
  });
  const doc = { body: {}, querySelectorAll: () => [] };
  const image = {
    nodeType: 1,
    tagName: "IMG",
    src: "https://cdn.cloudflare.steamstatic.com/steam/apps/1/library_600x900.jpg",
  };

  h.miniBadgeWatchdog.setDocument(doc);
  h.miniBadgeWatchdog.attach(true);
  h.miniBadgeWatchdog.mutate([{
    type: "childList",
    addedNodes: [image],
  }]);
  image.src = "https://cdn.cloudflare.steamstatic.com/steam/apps/2/library_600x900.jpg";
  h.miniBadgeWatchdog.mutate([{
    type: "attributes",
    attributeName: "src",
    target: image,
  }]);
  await flush();

  assert.deepEqual(h.networkCalls, ["1", "2"]);
});

test("entering Game Mode during a running preload shows the start toast", async () => {
  const h = createHarness(true, undefined, { uiMode: 7 });
  h.miniBadgeToast.reset({
    gamepadUiActive: false,
    networkActive: true,
    total: 4,
    targetIds: ["1", "2", "3", "4"],
    queue: ["2", "3", "4"],
    queueRunning: true,
  });

  h.miniBadgeToast.startUiModeTracking();
  await flush();
  assert.deepEqual(h.toastMessages, []);
  h.changeUiMode(4);
  assert.deepEqual(h.toastMessages.map(({ body, duration }) => ({ body, duration })), [
    { body: "Loading HDR data for 4 games", duration: 5000 },
  ]);
});

test("leaving Game Mode during a running preload suppresses the completion toast", async () => {
  const h = createHarness(true, undefined, { uiMode: 4 });
  h.miniBadgeToast.reset({
    gamepadUiActive: true,
    networkActive: true,
    total: 2,
    targetIds: ["1", "2"],
    queue: ["2"],
    queueRunning: true,
  });

  h.miniBadgeToast.startUiModeTracking();
  await flush();
  h.miniBadgeToast.update();
  h.changeUiMode(7);
  h.miniBadgeToast.setWorkerState([], false);
  h.miniBadgeToast.update();

  assert.deepEqual(h.toasts, ["Loading HDR data for 2 games"]);
});

test("a completed mini-badge preload allows a later preload to notify again", () => {
  const h = createHarness(true);
  h.miniBadgeToast.reset({
    gamepadUiActive: true,
    networkActive: true,
    total: 1,
    targetIds: ["1"],
    queue: ["1"],
    queueRunning: true,
  });
  h.miniBadgeToast.update();
  h.miniBadgeToast.setWorkerState([], false);
  h.miniBadgeToast.update();

  h.miniBadgeToast.setNetworkActive(true);
  h.miniBadgeToast.setWorkerState(["1"], true);
  h.miniBadgeToast.update();
  h.miniBadgeToast.setWorkerState([], false);
  h.miniBadgeToast.update();

  assert.deepEqual(h.toasts, [
    "Loading HDR data for 1 game",
    "HDR data loaded for 1 game",
    "Loading HDR data for 1 game",
    "HDR data loaded for 1 game",
  ]);
});

test("plugin dismount unregisters mini-badge UI mode tracking", () => {
  const h = createHarness(true);
  const plugin = h.loadPlugin();
  assert.equal(h.uiModeUnregisters(), 0);
  plugin.onDismount();
  assert.equal(h.uiModeUnregisters(), 1);

  h.miniBadgeToast.reset({
    gamepadUiActive: false,
    networkActive: true,
    total: 1,
    targetIds: ["1"],
    queue: ["1"],
    queueRunning: true,
  });
  h.changeUiMode(4);
  assert.deepEqual(h.toastMessages, []);
});

function createEsmHarness(esm = true, extra = {}) {
  return createHarness(true, undefined, {
    esm,
    ...extra,
    appStore: appStoreWith({ appid: 3669870, display_name: "ESM HDR game", app_type: 1 }),
    persistentCache: { "3669870": { ...nativePersistentInfo, appid: "3669870" } },
  });
}

test("ESM setter enables HDR without Webpack", async () => {
  const h = createEsmHarness();
  await h.initialize();
  h.clearLaunchCache();
  await h.startGame("3669870");
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled", true]]);
});

test("ESM setter restores previous HDR state", async () => {
  const h = createEsmHarness();
  await h.initialize();
  h.clearLaunchCache();
  await h.startGame("3669870");
  await h.exitApp("3669870");
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled", true], ["gamescope_hdr_enabled", false]]);
});

test("Missing ESM setter fails closed", async () => {
  const h = createEsmHarness("missing");
  await h.initialize();
  h.clearLaunchCache();
  await h.startGame("3669870");
  await h.exitApp("3669870");
  assert.deepEqual(h.hdrWrites, []);
});

for (const mode of ["direct", "direct-throws", "duplicate"]) {
  test(`HDR setter succeeds in ${mode} mode`, async () => {
    const h = createEsmHarness(mode);
    await h.initialize();
    h.clearLaunchCache();
    await h.startGame("3669870");
    await h.exitApp("3669870");
    assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled", true], ["gamescope_hdr_enabled", false]]);
  });
}
for (const mode of ["ambiguous", "scope-throws", "missing-api"]) {
  test(`HDR setter fails closed in ${mode} mode`, async () => {
    const h = createEsmHarness(mode);
    await h.initialize();
    h.clearLaunchCache();
    await h.startGame("3669870");
    await h.exitApp("3669870");
    assert.deepEqual(h.hdrWrites, []);
  });
}
test("Explicit Steam rejection is reported as an error", async () => {
  const logs = [];
  const h = createEsmHarness("rejected", { esmLogs: logs });
  await h.initialize();
  h.clearLaunchCache();
  await h.startGame("3669870");
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled", true]]);
  assert.ok(logs.some((line) => line.includes("Steam rejected the HDR setting")));
});

async function createWatchdogHarness() {
  const h = createEsmHarness("direct");
  await h.initialize();
  h.clearLaunchCache();
  await h.startGame("3669870");
  return h;
}
test("Watchdog restores HDR after forced game exit", async () => {
  const h = await createWatchdogHarness();
  await h.pollRunningApps([3669870]);
  for (let i=0;i<3;i++) await h.pollRunningApps([]);
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled",true],["gamescope_hdr_enabled",false]]);
});
test("Watchdog tolerates transient empty running list", async () => {
  const h = await createWatchdogHarness();
  await h.pollRunningApps([3669870]);
  await h.pollRunningApps([]);
  await h.pollRunningApps([]);
  await h.pollRunningApps([3669870]);
  await h.pollRunningApps([]);
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled",true]]);
});
test("Watchdog ignores unavailable running list", async () => {
  const h = await createWatchdogHarness();
  await h.pollRunningApps([3669870]);
  for (let i=0;i<5;i++) await h.pollRunningApps(null);
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled",true]]);
});
test("Watchdog does not duplicate normal restoration", async () => {
  const h = await createWatchdogHarness();
  await h.pollRunningApps([3669870]);
  await h.exitApp("3669870");
  for (let i=0;i<5;i++) await h.pollRunningApps([]);
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled",true],["gamescope_hdr_enabled",false]]);
});
test("Watchdog does not restore before game is observed running", async () => {
  const h = await createWatchdogHarness();
  for (let i=0;i<5;i++) await h.pollRunningApps([]);
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled",true]]);
});

function createRaceHarness(extra = {}) {
  return createHarness(true, undefined, { trackHdrState: true, persistentCache: { "456": nativePersistentInfo, "457": { ...nativePersistentInfo, appid: "457" } }, ...extra });
}
test("Overlapping games restore the original HDR state only after the final exit", async () => {
  const h = createRaceHarness();
  await h.initialize();
  h.clearLaunchCache();
  await h.runLaunch("456");
  await h.runLaunch("457");
  await h.exitApp("456");
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled", true], ["gamescope_hdr_enabled", true]]);
  await h.exitApp("457");
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled", true], ["gamescope_hdr_enabled", true], ["gamescope_hdr_enabled", false]]);
});
test("Duplicate launch preserves the original HDR baseline", async () => {
  const h = createRaceHarness();
  await h.initialize();
  h.clearLaunchCache();
  await h.runLaunch("456");
  await h.runLaunch("456");
  await h.exitApp("456");
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled", true], ["gamescope_hdr_enabled", true], ["gamescope_hdr_enabled", false]]);
});
test("Delayed restore cannot overwrite a newer launch", async () => {
  const read = deferred();
  const h = createRaceHarness({ restoreReadDeferred: read });
  await h.initialize();
  h.clearLaunchCache();
  await h.runLaunch("456");
  const exit = h.exitApp("456");
  await flush();
  const launch = h.runLaunch("457");
  await flush();
  read.resolve({ ...h.persisted });
  await Promise.all([exit, launch]);
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled", true], ["gamescope_hdr_enabled", true]]);
  await h.exitApp("457");
  assert.deepEqual(h.hdrWrites, [["gamescope_hdr_enabled", true], ["gamescope_hdr_enabled", true], ["gamescope_hdr_enabled", false]]);
});

// Session handling: 456 and 457 want HDR, 458 is an SDR game.
async function createSessionHarness(extra = {}) {
  const h = createRaceHarness({
    persistentCache: {
      "456": nativePersistentInfo,
      "457": { ...nativePersistentInfo, appid: "457" },
      "458": { ...sdrPersistentInfo, appid: "458" },
      "3380832300": { ...nativePersistentInfo, appid: "3380832300", game: "Gigapocalypse", non_steam: true },
    },
    appStore: appStoreWith(nonSteamOverview),
    ...extra,
  });
  await h.initialize();
  h.clearLaunchCache();
  return h;
}

test("a cancelled launch that never ran does not block later restores", async () => {
  const h = await createSessionHarness();
  await h.launch("458");
  await h.poll([], 59);
  await h.launch("456");
  await h.poll([456]);
  await h.exitApp("456");
  assert.equal(h.hdrState, false);
  await h.launch("457");
  await h.poll([457]);
  await h.exitApp("457");
  await h.poll([], 60);
  assert.equal(h.hdrState, false);
  h.hdrState = true;
  await h.launch("458");
  await h.exitApp("458");
  assert.equal(h.hdrState, true, "a new session captures a new baseline");
});

test("a cancelled HDR launch is restored after the never-started limit", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.poll([], 59);
  assert.equal(h.hdrState, true);
  await h.poll([]);
  assert.equal(h.hdrState, false);
});

test("a very short session with a lifetime exit restores without the watchdog", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.exitApp("456");
  assert.deepEqual(h.writes(), [true, false]);
});

test("a long-running launch action does not count as a cancelled launch", async () => {
  const h = await createSessionHarness();
  await h.startGame(nonSteamOverview.m_gameid);
  await h.poll([], 200);
  assert.equal(h.hdrState, true);
  h.endLaunchAction();
  await h.poll([], 59);
  assert.equal(h.hdrState, true);
  await h.poll([]);
  assert.equal(h.hdrState, false);
});

test("a game reported running but absent from RunningApps keeps its HDR state", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.lifetime(456, true);
  await h.poll([], 200);
  assert.equal(h.hdrState, true);
  await h.exitApp("456");
  assert.equal(h.hdrState, false);
});

test("ending a nested SDR game returns to the HDR game still running", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.launch("458");
  assert.equal(h.hdrState, false);
  await h.exitApp("458");
  assert.equal(h.hdrState, true);
  await h.exitApp("456");
  assert.equal(h.hdrState, false);
  assert.deepEqual(h.writes(), [true, false, true, false]);
});

test("ending a nested HDR game returns to the SDR game still running", async () => {
  const h = await createSessionHarness();
  h.hdrState = true;
  await h.launch("458");
  await h.launch("456");
  await h.exitApp("456");
  assert.equal(h.hdrState, false);
  await h.exitApp("458");
  assert.equal(h.hdrState, true);
});

test("ending the older game does not disturb the newer mixed session", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.launch("458");
  await h.exitApp("456");
  assert.deepEqual(h.writes(), [true, false]);
  await h.exitApp("458");
  assert.deepEqual(h.writes(), [true, false, false]);
});

test("a relaunched game becomes the most recent session again", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.launch("458");
  await h.launch("456");
  await h.launch("457");
  await h.exitApp("457");
  assert.equal(h.hdrState, true);
  assert.deepEqual(h.writes(), [true, false, true, true]);
});

test("Non-Steam exit is restored by the watchdog when Steam reports AppID 0", async () => {
  const h = await createSessionHarness();
  await h.startGame(nonSteamOverview.m_gameid);
  h.endLaunchAction();
  await h.poll([3380832300]);
  await h.lifetime(0, false);
  assert.equal(h.hdrState, true);
  await h.poll([], 2);
  assert.equal(h.hdrState, true);
  await h.poll([]);
  assert.equal(h.hdrState, false);
});

test("mixed Non-Steam HDR and Steam SDR sessions restore in order", async () => {
  const h = await createSessionHarness();
  await h.startGame(nonSteamOverview.m_gameid);
  h.endLaunchAction();
  await h.poll([3380832300]);
  await h.launch("458");
  await h.poll([3380832300, 458]);
  assert.equal(h.hdrState, false);
  await h.exitApp("458");
  assert.equal(h.hdrState, true);
  await h.lifetime(0, false);
  await h.poll([], 3);
  assert.equal(h.hdrState, false);
});

test("a quick relaunch after a forced exit does not inherit missed checks", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.poll([456]);
  await h.poll([], 2);
  await h.launch("456");
  await h.poll([], 5);
  assert.equal(h.hdrState, true);
  await h.poll([456]);
  await h.poll([], 3);
  assert.equal(h.hdrState, false);
});

test("invalid RunningApps entries pause exit detection", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.poll([456]);
  for (const value of [[null], [{}], "invalid", undefined]) {
    h.setRunningApps(value);
    await h.pollUnchanged(5);
  }
  assert.equal(h.hdrState, true);
  await h.poll([], 3);
  assert.equal(h.hdrState, false);
});

test("an unreadable baseline is never replaced by a plugin-written value", async () => {
  const h = await createSessionHarness();
  h.hdrState = undefined;
  await h.launch("456");
  await h.launch("458");
  await h.exitApp("456");
  await h.exitApp("458");
  assert.deepEqual(h.writes(), [true, false], "no restore to a guessed value");
  h.hdrState = true;
  await h.launch("458");
  await h.exitApp("458");
  assert.equal(h.hdrState, true);
});

test("disabling restore keeps the game's HDR state and drops the baseline", async () => {
  const h = await createSessionHarness({ restorePrevious: false });
  await h.launch("456");
  await h.exitApp("456");
  assert.deepEqual(h.writes(), [true]);
  h.setSettingsBehavior((settings) => Promise.resolve({ ...settings, restore_previous_hdr_state: true }));
  await h.launch("458");
  await h.exitApp("458");
  assert.equal(h.hdrState, true, "the later session uses its own baseline");
});

test("a failed restore is retried until Steam accepts it", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  let failures = 2;
  h.setWriteBehavior((_enabled, apply) => {
    if (failures-- > 0) return false;
    apply();
    return true;
  });
  await h.exitApp("456");
  assert.equal(h.hdrState, true);
  await h.poll([]);
  assert.equal(h.hdrState, true);
  await h.poll([]);
  assert.equal(h.hdrState, false);
  await h.poll([], 5);
  assert.deepEqual(h.writes(), [true, false, false, false]);
});

test("a failed settings read during restore is retried", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  h.setSettingsBehavior(() => Promise.reject(new Error("RPC failed")));
  await h.exitApp("456");
  h.setSettingsBehavior(undefined);
  h.setRunningApps(undefined);
  await h.pollUnchanged();
  assert.equal(h.hdrState, false);
});

test("only one restore retry is queued while an attempt is pending", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  h.setWriteBehavior(() => false);
  await h.exitApp("456");
  h.setWriteBehavior(undefined);
  let reads = 0;
  h.setSettingsBehavior(() => { reads += 1; return new Promise(() => {}); });
  await h.poll([], 3);
  assert.equal(reads, 1);
  await h.expireHdrTimeouts();
  assert.equal(reads, 1);
  h.setSettingsBehavior(undefined);
  await h.poll([]);
  assert.equal(h.hdrState, false);
});

test("restore retries are bounded and drop the outdated baseline", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  h.setWriteBehavior(() => Promise.reject(new Error("write failed")));
  await h.exitApp("456");
  await h.poll([], 20);
  assert.deepEqual(h.writes(), [true, false, false, false, false, false]);
  h.setWriteBehavior(undefined);
  h.hdrState = true;
  await h.launch("456");
  await h.exitApp("456");
  assert.equal(h.hdrState, true, "the user's later choice is preserved");
});

test("a new launch takes over from a failing restore and keeps the baseline", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  h.setWriteBehavior(() => false);
  await h.exitApp("456");
  h.setWriteBehavior(undefined);
  await h.launch("457");
  await h.poll([457], 5);
  assert.equal(h.hdrState, true);
  await h.exitApp("457");
  assert.equal(h.hdrState, false);
});

test("HDR writes never overlap", async () => {
  const h = await createSessionHarness();
  const gates = [];
  let active = 0;
  let maximum = 0;
  h.setWriteBehavior((_enabled, apply) => {
    const gate = deferred();
    gates.push(gate);
    maximum = Math.max(maximum, ++active);
    return gate.promise.then(() => { active -= 1; apply(); return true; });
  });
  await h.launch("456");
  await h.launch("458");
  await h.lifetime(458, false);
  assert.deepEqual(h.writes(), [true]);
  for (let i = 0; i < 4 && gates[i]; i++) {
    gates[i].resolve();
    await flush();
    await flush();
  }
  assert.equal(maximum, 1);
  assert.equal(h.hdrState, true);
});

test("an exit while the launch waits in the queue cancels its write", async () => {
  const h = await createSessionHarness();
  const gate = deferred();
  h.setWriteBehavior((_enabled, apply) => gate.promise.then(() => { apply(); return true; }));
  await h.launch("458");
  await h.launch("456");
  await h.exitApp("456");
  gate.resolve();
  await flush();
  assert.deepEqual(h.writes(), [false]);
});

test("disabling Auto HDR while the launch waits in the queue cancels its write", async () => {
  const h = await createSessionHarness();
  await h.mount();
  const gate = deferred();
  h.setWriteBehavior((_enabled, apply) => gate.promise.then(() => { apply(); return true; }));
  await h.launch("458");
  await h.launch("456");
  const change = h.change(false);
  await flush();
  h.saves[0].resolve();
  await change;
  gate.resolve();
  await flush();
  assert.deepEqual(h.writes(), [false]);
});

test("a hanging Steam write does not block later sessions", async () => {
  const h = await createSessionHarness();
  h.setWriteBehavior(() => new Promise(() => {}));
  await h.launch("456");
  h.setWriteBehavior(undefined);
  await h.launch("457");
  assert.deepEqual(h.writes(), [true]);
  await h.expireHdrTimeouts();
  assert.deepEqual(h.writes(), [true, true]);
  assert.equal(h.hdrState, true);
});

test("a hanging settings read does not block later sessions", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  h.setSettingsBehavior(() => new Promise(() => {}));
  await h.exitApp("456");
  h.setSettingsBehavior(undefined);
  await h.launch("457");
  await h.expireHdrTimeouts();
  assert.deepEqual(h.writes(), [true, true]);
  await h.exitApp("457");
  assert.equal(h.hdrState, false);
});

test("completed operations clear their timeout", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.exitApp("456");
  assert.equal(h.pendingHdrTimeouts(), 0);
});

async function lateWriteHarness() {
  const h = await createSessionHarness();
  const late = [];
  const hang = () => h.setWriteBehavior((_enabled, apply) => {
    const gate = deferred();
    late.push({
      async complete() { apply(); gate.resolve(true); await flush(); await flush(); },
      async fail() { apply(); gate.reject(new Error("late failure")); await flush(); await flush(); },
      async refuse() { gate.resolve(false); await flush(); await flush(); },
    });
    return gate.promise;
  });
  return { h, late, hang, resume: () => h.setWriteBehavior(undefined) };
}

for (const outcome of ["complete", "fail"]) {
  test(`a launch write that ends late (${outcome}) cannot undo a newer restore`, async () => {
    const { h, late, hang, resume } = await lateWriteHarness();
    hang();
    await h.launch("456");
    await h.expireHdrTimeouts();
    resume();
    await h.exitApp("456");
    assert.equal(h.hdrState, false);
    await late[0][outcome]();
    assert.equal(h.hdrState, false);
    assert.deepEqual(h.writes(), [true, false, false]);
  });
}

test("a restore write that completes late cannot undo a newer launch", async () => {
  const { h, late, hang, resume } = await lateWriteHarness();
  await h.launch("456");
  hang();
  await h.exitApp("456");
  await h.expireHdrTimeouts();
  resume();
  await h.launch("457");
  await late[0].complete();
  assert.equal(h.hdrState, true);
  await h.exitApp("457");
  assert.equal(h.hdrState, false);
});

test("a late completion during a newer write is corrected afterwards", async () => {
  const { h, late, hang, resume } = await lateWriteHarness();
  hang();
  await h.launch("456");
  await h.expireHdrTimeouts();
  await h.exitApp("456");
  assert.deepEqual(h.writes(), [true, false]);
  resume();
  await late[1].complete();
  await late[0].complete();
  assert.equal(h.hdrState, false);
});

test("late completions without a conflicting newer request cause no extra write", async () => {
  const { h, late, hang, resume } = await lateWriteHarness();
  hang();
  await h.launch("456");
  await h.expireHdrTimeouts();
  await late[0].complete();
  assert.equal(h.hdrState, true);
  assert.deepEqual(h.writes(), [true]);
  hang();
  await h.launch("457");
  await h.expireHdrTimeouts();
  resume();
  await h.launch("458");
  await late[1].refuse();
  assert.deepEqual(h.writes(), [true, true, false]);
});

test("a late write with the newest requested value needs no correction", async () => {
  const { h, late, hang, resume } = await lateWriteHarness();
  hang();
  await h.launch("456");
  await h.expireHdrTimeouts();
  resume();
  await h.launch("457");
  await late[0].complete();
  assert.equal(h.hdrState, true);
  assert.deepEqual(h.writes(), [true, true]);
});

test("a queued newer launch makes a late-write correction unnecessary", async () => {
  const { h, late, hang, resume } = await lateWriteHarness();
  hang();
  await h.launch("456");
  await h.expireHdrTimeouts();
  await h.exitApp("456");
  resume();
  await h.launch("457");
  await late[0].complete();
  await late[1].complete();
  assert.equal(h.hdrState, true);
  assert.deepEqual(h.writes(), [true, false, true]);
});

test("a late completion after plugin unload does not write again", async () => {
  const { h, late, hang, resume } = await lateWriteHarness();
  hang();
  await h.launch("456");
  await h.expireHdrTimeouts();
  resume();
  await h.exitApp("456");
  h.stopLaunchRuntime();
  await late[0].complete();
  assert.deepEqual(h.writes(), [true, false]);
});

test("the exit watchdog starts once with the plugin and stops on dismount", async () => {
  const h = await createSessionHarness();
  assert.equal(h.watchdogTimers().length, 0);
  const plugin = h.loadPlugin();
  await flush();
  assert.equal(h.watchdogTimers().length, 1);
  assert.equal(h.watchdogTimers()[0].delay, 1000);
  await h.launch("456");
  h.setRunningApps([{ appid: 456 }]);
  h.watchdogTimers()[0].callback();
  h.setRunningApps([]);
  for (let i = 0; i < 3; i++) h.watchdogTimers()[0].callback();
  await flush();
  assert.equal(h.hdrState, false);
  plugin.onDismount();
  assert.equal(h.watchdogTimers().length, 0);
  h.loadPlugin();
  assert.equal(h.watchdogTimers().length, 1);
});

test("an ambiguous Webpack setter never reaches the ESM search on launch", async () => {
  const written = [];
  const factory = () => function factory() { /* SteamClient.Settings.SetSetting clientSettings */ };
  const setter = () => function setter(setting, value) {
    // SteamClient.Settings.SetSetting
    written.push([setting, value]);
  };
  const h = await createSessionHarness({
    webpackFactories: { 1: factory(), 2: factory() },
    webpackModules: { 1: { a: setter() }, 2: { b: setter() } },
    scopeSetter: setter(),
  });
  await h.launch("456");
  assert.deepEqual(written, []);
});

// ---- Second review: orphaned sessions, unload, manual changes, watchdog gaps ----

for (const [kind, start, appid] of [
  ["Steam", (h) => h.launch("456"), 456],
  ["Non-Steam", (h) => h.startGame(nonSteamOverview.m_gameid), 3380832300],
]) {
  test(`${kind}: a launch action without an end event cannot orphan the session`, async () => {
    const h = await createSessionHarness({
      appStore: appStoreWith(nonSteamOverview, { appid: 456, display_name: "HDR", app_type: 1 }),
    });
    await (kind === "Steam" ? h.startGame("456") : start(h));
    await h.poll([], 299);
    assert.equal(h.hdrState, true, "a long launch keeps its HDR state");
    await h.poll([]);
    assert.equal(h.hdrState, false);
    await h.launch("457");
    await h.exitApp("457");
    assert.equal(h.hdrState, false);
  });

  test(`${kind}: a missing lifetime end event cannot orphan the session`, async () => {
    const h = await createSessionHarness();
    await start(h);
    h.endLaunchAction();
    await h.lifetime(appid, true);
    await h.poll([], 299);
    assert.equal(h.hdrState, true);
    await h.poll([]);
    assert.equal(h.hdrState, false);
    await h.launch("457");
    await h.exitApp("457");
    assert.equal(h.hdrState, false);
  });

  test(`${kind}: a launch that outlasts the limit gets HDR back once it runs`, async () => {
    const h = await createSessionHarness();
    await start(h);
    await h.poll([], 400);
    assert.equal(h.hdrState, false);
    await h.poll([appid]);
    assert.equal(h.hdrState, true);
    await h.poll([], 3);
    assert.equal(h.hdrState, false);
  });

  test(`${kind}: a running game missing from several lists gets HDR back`, async () => {
    const h = await createSessionHarness();
    await start(h);
    h.endLaunchAction();
    await h.poll([appid]);
    await h.poll([], 3);
    assert.equal(h.hdrState, false);
    await h.poll([appid]);
    assert.equal(h.hdrState, true);
    await h.poll([], 3);
    assert.equal(h.hdrState, false);
  });
}

test("a hanging launch-cache read cannot block later restores", async () => {
  const options = { cacheOnlyDeferred: deferred() };
  const h = await createSessionHarness(options);
  h.setLaunchCache("456", { ...nativePersistentInfo });
  await h.launch("456");
  await h.launch("458");
  await h.exitApp("456");
  assert.equal(h.hdrState, true, "the pending launch decides the next state");
  await h.expireHdrTimeouts();
  assert.equal(h.hdrState, false);
  await h.exitApp("458");
  assert.equal(h.hdrState, false);
});

test("a launch action without an end event does not block later starts forever", async () => {
  const h = await createSessionHarness({
    appStore: appStoreWith({ appid: 456, display_name: "HDR", app_type: 1 }, { appid: 458, display_name: "SDR", app_type: 1 }),
  });
  await h.startGame("458");
  await h.poll([], 299);
  await h.startGame("456");
  assert.deepEqual(h.writes(), [false], "the first START still wins during its launch cycle");
  await h.poll([]);
  await h.startGame("456");
  assert.equal(h.hdrState, true);
});

test("unload during the restore settings read prevents the write", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  const read = deferred();
  h.setSettingsBehavior(() => read.promise);
  await h.exitApp("456");
  h.stopLaunchRuntime();
  read.resolve({ ...h.persisted });
  await flush();
  assert.deepEqual(h.writes(), [true]);
});

test("unload discards queued launches, exits and retries", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.launch("458");
  const gate = deferred();
  h.setWriteBehavior((_enabled, apply) => gate.promise.then(() => { apply(); return true; }));
  await h.exitApp("458");
  assert.deepEqual(h.writes(), [true, false, true]);
  await h.launch("457");
  await h.exitApp("456");
  await h.exitApp("457");
  h.stopLaunchRuntime();
  gate.resolve();
  await flush();
  await flush();
  assert.deepEqual(h.writes(), [true, false, true]);
});

test("events that still arrive after unload never write", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.poll([456]);
  h.stopLaunchRuntime();
  await h.launch("457");
  await h.exitApp("456");
  await h.poll([], 70);
  await h.poll([456]);
  await h.lifetime(456, true);
  assert.deepEqual(h.writes(), [true]);
});

test("a user change during a failing restore is not overwritten by retries", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.poll([456]);
  h.setWriteBehavior(() => false);
  await h.exitApp("456");
  h.hdrState = false;
  await h.poll([]);
  h.hdrState = true;
  h.setWriteBehavior(undefined);
  await h.poll([], 10);
  assert.equal(h.hdrState, true);
  assert.deepEqual(h.writes(), [true, false]);
});

test("a user change is not overwritten by a late-write correction", async () => {
  const { h, late, hang, resume } = await lateWriteHarness();
  hang();
  await h.launch("456");
  await h.expireHdrTimeouts();
  resume();
  await h.exitApp("456");
  await h.poll([], 3);
  h.hdrState = true;
  await h.poll([], 3);
  await late[0].complete();
  assert.equal(h.hdrState, true);
  assert.deepEqual(h.writes(), [true, false]);
});

test("missed checks separated by unavailable lists are not consecutive", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.poll([456]);
  for (const gap of [undefined, "invalid", [null], [{}]]) {
    await h.poll([], 2);
    h.setRunningApps(gap);
    await h.pollUnchanged();
  }
  assert.equal(h.hdrState, true);
  await h.poll([], 2);
  assert.equal(h.hdrState, true);
  await h.poll([]);
  assert.equal(h.hdrState, false);
});

test("a seen game also ends when its list keeps failing in between", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.poll([456]);
  for (let i = 0; i < 59; i++) {
    await h.poll([]);
    h.setRunningApps(undefined);
    await h.pollUnchanged();
  }
  assert.equal(h.hdrState, true);
  await h.poll([]);
  assert.equal(h.hdrState, false);
});

test("unavailable lists neither count for nor restart the never-started limit", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.poll([], 30);
  h.setRunningApps(undefined);
  await h.pollUnchanged(500);
  await h.poll([], 29);
  assert.equal(h.hdrState, true);
  await h.poll([]);
  assert.equal(h.hdrState, false);
});

test("a listed game counts as running even if other entries are invalid", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.poll([456]);
  await h.poll([], 2);
  h.setRunningApps([null, { appid: 456 }]);
  await h.pollUnchanged();
  await h.poll([], 2);
  assert.equal(h.hdrState, true);
  await h.launch("457");
  h.setRunningApps([{ appid: 457 }, {}]);
  await h.pollUnchanged();
  await h.poll([], 3);
  assert.equal(h.hdrState, false);
});

test("a throwing RunningApps getter is treated as unavailable", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.poll([456]);
  await h.poll([], 2);
  h.setSteamUiStore({ get RunningApps() { throw new Error("not ready"); } });
  await h.pollUnchanged(5);
  await h.poll([], 2);
  assert.equal(h.hdrState, true);
});

test("a resumed older session does not displace the newest game", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.poll([456]);
  await h.launch("458");
  await h.poll([458], 3);
  await h.poll([456, 458]);
  assert.equal(h.hdrState, false);
  await h.exitApp("458");
  assert.equal(h.hdrState, true);
  await h.exitApp("456");
  assert.equal(h.hdrState, false);
});

test("a resumed session is not restarted after Auto HDR was disabled", async () => {
  const h = await createSessionHarness();
  await h.mount();
  await h.launch("456");
  await h.poll([456]);
  await h.poll([], 3);
  const change = h.change(false);
  await flush();
  h.saves[0].resolve();
  await change;
  await h.poll([456], 3);
  assert.deepEqual(h.writes(), [true, false]);
});

test("a START without Auto HDR discards the suspended session", async () => {
  const h = await createSessionHarness();
  await h.mount();
  await h.launch("456");
  await h.poll([456]);
  await h.poll([], 3);
  const off = h.change(false);
  await flush();
  h.saves[0].resolve();
  await off;
  await h.launch("456");
  const on = h.change(true);
  await flush();
  h.saves[1].resolve();
  await on;
  await h.poll([456], 3);
  assert.deepEqual(h.writes(), [true, false]);
});

test("a confirmed exit is final even if the list lags behind", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.poll([456]);
  await h.exitApp("456");
  await h.poll([456], 5);
  assert.deepEqual(h.writes(), [true, false]);
  await h.launch("456");
  await h.poll([456]);
  await h.poll([], 3);
  await h.exitApp("456");
  await h.poll([456], 5);
  assert.deepEqual(h.writes(), [true, false, true, false]);
});

test("a reported start resumes a suspended session that is not listed", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.poll([], 60);
  assert.equal(h.hdrState, false);
  await h.lifetime(456, true);
  assert.equal(h.hdrState, true);
  await h.poll([], 299);
  assert.equal(h.hdrState, true);
  await h.poll([]);
  assert.equal(h.hdrState, false);
});

test("a relaunch queued behind a suspension keeps its own session", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.poll([456]);
  await h.launch("458");
  const gate = deferred();
  h.setWriteBehavior((_enabled, apply) => gate.promise.then(() => { apply(); return true; }));
  await h.launch("457");
  await h.poll([458, 457], 3);
  await h.launch("456");
  h.setWriteBehavior(undefined);
  gate.resolve();
  await flush();
  await flush();
  await h.exitApp("457");
  await h.exitApp("458");
  assert.equal(h.hdrState, true);
  await h.exitApp("456");
  assert.equal(h.hdrState, false);
});

test("a delayed store update is not captured as the next baseline", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  let update;
  h.setWriteBehavior((_enabled, apply) => { update = apply; return true; });
  await h.exitApp("456");
  assert.equal(h.hdrState, true, "Steam has not updated its store yet");
  h.setWriteBehavior(undefined);
  await h.launch("457");
  update();
  await h.exitApp("457");
  assert.equal(h.hdrState, false);
});

test("samples taken while Steam still processes a write do not count", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  const gate = deferred();
  let update;
  h.setWriteBehavior((_enabled, apply) => { update = apply; return gate.promise; });
  await h.exitApp("456");
  await h.poll([], 4);
  gate.resolve(true);
  await flush();
  h.setWriteBehavior(undefined);
  await h.launch("457");
  update();
  await h.exitApp("457");
  assert.equal(h.hdrState, false);
});

test("a setter that throws does not disturb later state tracking", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  h.setWriteBehavior(() => { throw new Error("setter failed"); });
  await h.exitApp("456");
  h.hdrState = false;
  await h.poll([], 3);
  h.setWriteBehavior(undefined);
  h.hdrState = true;
  await h.poll([], 5);
  assert.deepEqual(h.writes(), [true, false]);
});

test("a user change after the last write is captured as the next baseline", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.exitApp("456");
  h.hdrState = true;
  await h.launch("458");
  await h.exitApp("458");
  assert.equal(h.hdrState, true);
});

test("a store that never reflects writes is trusted after stable samples", async () => {
  const h = await createSessionHarness();
  h.setWriteBehavior(() => true);
  await h.launch("456");
  await h.exitApp("456");
  await h.launch("456");
  h.setSettingsBehavior((settings) => Promise.resolve({ ...settings, restore_previous_hdr_state: false }));
  await h.exitApp("456");
  await h.poll([], 3);
  h.setSettingsBehavior(undefined);
  h.setWriteBehavior(undefined);
  await h.launch("457");
  await h.exitApp("457");
  assert.equal(h.hdrState, false);
});

test("a delayed store update is not mistaken for a completed restore", async () => {
  const h = await createSessionHarness();
  let update;
  h.setWriteBehavior((_enabled, apply) => { update = apply; return true; });
  await h.launch("456");
  h.setWriteBehavior(() => false);
  await h.exitApp("456");
  await h.poll([], 2);
  update();
  h.setWriteBehavior(undefined);
  await h.poll([]);
  assert.equal(h.hdrState, false);
  await h.poll([], 5);
  assert.deepEqual(h.writes(), [true, false, false]);
});

test("a delayed store update does not prevent a late-write correction", async () => {
  const { h, late, hang } = await lateWriteHarness();
  hang();
  await h.launch("456");
  await h.expireHdrTimeouts();
  let update;
  h.hdrState = true;
  h.setWriteBehavior((_enabled, apply) => { update = apply; return true; });
  await h.exitApp("456");
  await h.poll([], 4);
  h.setWriteBehavior(undefined);
  await late[0].complete();
  update();
  assert.equal(h.hdrState, false);
  assert.deepEqual(h.writes(), [true, false, false]);
});

test("a recent change is not yet attributed to the user", async () => {
  const { h, late, hang, resume } = await lateWriteHarness();
  hang();
  await h.launch("456");
  await h.expireHdrTimeouts();
  resume();
  await h.exitApp("456");
  await h.poll([], 3);
  h.hdrState = true;
  await h.poll([], 2);
  await late[0].complete();
  assert.equal(h.hdrState, false);
});

test("a restarted runtime ignores work of the previous one", async () => {
  const h = await createSessionHarness();
  const plugin = h.loadPlugin();
  await flush();
  await h.startGame(nonSteamOverview.m_gameid);
  assert.deepEqual(h.writes(), [true]);
  const read = deferred();
  h.setSettingsBehavior(() => read.promise);
  await h.exitApp("3380832300");
  await h.launch("457");
  await h.exitApp("457");
  plugin.onDismount();
  h.setSettingsBehavior(undefined);
  h.hdrState = true;
  h.loadPlugin();
  await h.startGame(nonSteamOverview.m_gameid);
  read.resolve({ ...h.persisted });
  await flush();
  await flush();
  assert.deepEqual(h.writes(), [true, true], "START works without the old END event");
  await h.exitApp("3380832300");
  assert.equal(h.hdrState, true, "the new runtime uses its own baseline");
});

test("unload while Steam processes a restore leaves no state behind", async () => {
  const h = await createSessionHarness();
  const plugin = h.loadPlugin();
  await h.launch("456");
  const gate = deferred();
  h.setWriteBehavior((_enabled, apply) => gate.promise.then(() => { apply(); return true; }));
  await h.exitApp("456");
  plugin.onDismount();
  h.loadPlugin();
  h.setWriteBehavior(undefined);
  h.hdrState = true;
  await h.launch("458");
  gate.reject(new Error("write failed"));
  await flush();
  await flush();
  await h.poll([458], 10);
  assert.deepEqual(h.writes(), [true, false, false]);
  await h.exitApp("458");
  assert.equal(h.hdrState, true);
});

test("a running game or an unavailable list keeps the launch cycle active", async () => {
  const apps = [456, 458].map((appid) => ({ appid, display_name: "Game", app_type: 1 }));
  const h = await createSessionHarness({ appStore: appStoreWith(...apps) });
  await h.startGame("458");
  await h.poll([458], 400);
  h.setRunningApps(undefined);
  await h.pollUnchanged(400);
  await h.startGame("456");
  assert.deepEqual(h.writes(), [false]);
});

test("a queued exit wins over a suspension detected meanwhile", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  await h.poll([456]);
  const gate = deferred();
  h.setWriteBehavior((_enabled, apply) => gate.promise.then(() => { apply(); return true; }));
  await h.launch("457");
  await h.exitApp("456");
  await h.poll([457], 3);
  h.setWriteBehavior(undefined);
  gate.resolve();
  await flush();
  await flush();
  await h.exitApp("457");
  await h.poll([456], 3);
  assert.equal(h.hdrState, false);
});

test("the old instance does not count as evidence for a queued relaunch", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  const gate = deferred();
  h.setWriteBehavior((_enabled, apply) => gate.promise.then(() => { apply(); return true; }));
  await h.launch("457");
  await h.launch("456");
  await h.poll([456, 457]);
  h.setWriteBehavior(undefined);
  gate.resolve();
  await flush();
  await flush();
  await h.exitApp("457");
  await h.poll([], 5);
  assert.equal(h.hdrState, true);
});

test("a restore superseded by a new launch does not read the settings", async () => {
  const h = await createSessionHarness();
  await h.launch("456");
  let reads = 0;
  h.setSettingsBehavior((settings) => { reads += 1; return Promise.resolve(settings); });
  const exit = h.exitApp("456");
  await h.launch("457");
  await exit;
  assert.equal(reads, 0);
  assert.deepEqual(h.writes(), [true, true]);
});

async function createReloadHarness() {
  const h = await createSessionHarness();
  const plugin = h.loadPlugin();
  await flush();
  return { h, unload: () => plugin.onDismount(), load: () => h.loadPlugin() };
}

test("a restarted runtime forgets running and suspended sessions", async () => {
  const { h, unload, load } = await createReloadHarness();
  await h.launch("456");
  await h.poll([456]);
  await h.launch("457");
  await h.poll([457], 3);
  unload();
  load();
  h.hdrState = false;
  await h.poll([456, 457], 3);
  await h.launch("458");
  await h.exitApp("458");
  assert.deepEqual(h.writes(), [true, true, false, false]);
});

test("a START between unload and restart leaves nothing pending", async () => {
  const { h, unload, load } = await createReloadHarness();
  unload();
  await h.launch("457");
  load();
  await h.launch("456");
  await h.exitApp("456");
  assert.deepEqual(h.writes(), [true, false]);
});

test("a retry discarded by unload does not disable later retries", async () => {
  const { h, unload, load } = await createReloadHarness();
  await h.launch("456");
  h.setWriteBehavior(() => false);
  await h.exitApp("456");
  const gate = deferred();
  h.setWriteBehavior((_enabled, apply) => gate.promise.then(() => { apply(); return true; }));
  await h.launch("456");
  h.setWriteBehavior(() => false);
  await h.exitApp("456");
  gate.resolve();
  await flush();
  await flush();
  const read = deferred();
  h.setSettingsBehavior(() => read.promise);
  await h.exitApp("457");
  await h.poll([]);
  unload();
  read.resolve({ ...h.persisted });
  await flush();
  load();
  h.setSettingsBehavior(undefined);
  h.hdrState = false;
  h.setWriteBehavior(undefined);
  await h.launch("456");
  h.setWriteBehavior(() => false);
  await h.exitApp("456");
  h.setWriteBehavior(undefined);
  await h.poll([]);
  assert.equal(h.hdrState, false);
});

test("a late write of an unloaded runtime is not corrected after a restart", async () => {
  const { h, late, hang, resume } = await lateWriteHarness();
  hang();
  await h.launch("456");
  await h.expireHdrTimeouts();
  resume();
  await h.exitApp("456");
  h.stopLaunchRuntime();
  h.loadPlugin();
  await late[0].complete();
  assert.deepEqual(h.writes(), [true, false]);
});
