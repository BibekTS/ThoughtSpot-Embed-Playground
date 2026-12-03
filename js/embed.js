/**
 * embed.js — ThoughtSpot Visual Embed SDK wrapper
 *
 * Exported functions:
 *   initSDK(config)                                — initialises the SDK with AuthType.None
 *   doRender(section, config, callbacks, options)  — creates and renders the embed component
 */

import {
  init,
  AuthType,
  AuthStatus,
  SearchEmbed,
  SpotterEmbed,
  LiveboardEmbed,
  AppEmbed,
  EmbedEvent,
  Page,
  HostEvent,
  SpotterExperienceVersion,
  Action,
  RuntimeFilterOp,
  CustomActionsPosition,
  CustomActionTarget,
  startAutoMCPFrameRenderer,
  getInitConfig,
// TS-SDK-VERSION: 1.55.0 — must equal ts-sdk-version.json (smoke-test asserts it; ts-watch bumps
// marker + URL + JSON together). If you switch to the self-hosted /vendor/ URL, KEEP this marker:
// it is what the pin checks read once the version is gone from the import path.
} from 'https://unpkg.com/@thoughtspot/visual-embed-sdk@1.55.0/dist/tsembed.es.js';

// Base URL for our own backend (token service, write-back, filter proxy).
// Empty string → same-origin (when the page is served by server.js). Set window.TS_API_BASE
// in config.js to an absolute URL (e.g. 'http://localhost:3000') if you keep the frontend on
// a separate origin like VS Code Live Server.
const API_BASE = (typeof window !== 'undefined' && window.TS_API_BASE) || '';

/**
 * Re-exported so the Spotter MCP chat can turn the MCP server's `tsmcp=true` marker
 * iframes into real, SDK-authenticated embeds. It is a DOM observer, not an embed
 * component, so it belongs here (next to init) rather than in doRender.
 */
export { startAutoMCPFrameRenderer, getInitConfig };

/**
 * getAuthToken callback for trusted auth. Calls our backend token service, which holds the
 * secret and mints a short-lived bearer token. Resolves to the token STRING (required by the SDK).
 * Fires window.__onAuthToken({requestBody, response}) so the Live Token Inspector can show every
 * call — including silent autoLogin refreshes.
 */
async function fetchTrustedAuthToken(config) {
  const ta = config.trustedAuth || {};
  // The body is built by auth.js tokenRequestBody() — the one owner of its shape, shared with the
  // inspector's Mint button. It carries the full (non-secret) claim surface; the server injects the
  // secret_key, so nothing sensitive is sent from the browser. A fresh copy per call.
  const requestBody = { ...ta.requestBody };
  try {
    const resp = await fetch(`${API_BASE}${ta.tokenEndpoint || '/api/auth/token'}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(requestBody),
    });
    try { window.__onApiCall?.({ scope: 'playground', method: 'POST', path: ta.tokenEndpoint || '/api/auth/token', status: resp.status }); } catch (_) {}
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data?.token) {
      const msg = data?.error || `Token request failed (${resp.status})`;
      if (window.__onAuthToken) window.__onAuthToken({ requestBody, error: msg, response: data, host: config.thoughtSpotHost });
      throw new Error(msg);
    }
    if (window.__onAuthToken) window.__onAuthToken({ requestBody, response: data, host: config.thoughtSpotHost });
    return data.token;
  } catch (err) {
    if (window.__onAuthToken) window.__onAuthToken({ requestBody, error: err.message, host: config.thoughtSpotHost });
    throw err;
  }
}

// S58: the host's discovery bearer reuses the SDK's mint when one is IN FLIGHT for the same config
// (the SDK mints on init only on its first cookieless init); otherwise the host mints once itself.
// The SDK only ever receives tokens it requested itself (it never joins anything), so there is no
// DUPLICATE_TOKEN_ERR risk.
const mintKey = (c) => JSON.stringify([c.thoughtSpotHost, c.trustedAuth?.tokenEndpoint, c.trustedAuth?.requestBody]);
let sdkMint = null; // { key, p }: the SDK's in-flight getAuthToken mint
function sdkGetAuthToken(config) {
  const p = fetchTrustedAuthToken(config);
  const entry = { key: mintKey(config), p };
  sdkMint = entry;
  p.catch(() => {}).finally(() => { if (sdkMint === entry) sdkMint = null; }); // .catch FIRST, or the derived promise is an unhandled rejection
  return p;
}
/** Host-side mint: joins the SDK's in-flight mint for the same config, else mints once. Never feeds the SDK. */
export function mintTrustedToken(config) {
  if (sdkMint && sdkMint.key === mintKey(config)) return sdkMint.p;
  return fetchTrustedAuthToken(config);
}

/**
 * Initialise the ThoughtSpot SDK.
 *
 * For trusted-auth modes we supply getAuthToken + autoLogin; for 'None' the call is identical
 * to the original cookie-session behaviour. initSDK is safe to call repeatedly — each call
 * rebinds a fresh getAuthToken closure to the current config.trustedAuth values.
 *
 * @param {{ thoughtSpotHost: string, authType: string, trustedAuth?: object }} config  TS_CONFIG object
 */
export function initSDK(config) {
  // No host yet (fresh boot, or auth type picked before connecting) — init() throws on an
  // empty/invalid URL, which would abort the caller. Nothing can embed without a host anyway;
  // applyConfig() re-runs with the real host on Connect.
  if (!config.thoughtSpotHost) return;
  const base = {
    thoughtSpotHost: config.thoughtSpotHost,
    ...((config._customStyles || config._customContent || config._iconSpriteUrl) && {
      customizations: {
        ...(config._iconSpriteUrl && { iconSpriteUrl: config._iconSpriteUrl }), // sibling of style; https + CORS + CSP
        ...(config._customStyles && { style: config._customStyles }),
        ...(config._customContent && { content: config._customContent }), // Beta: UI-text relabels
      }
    }),
    // S74: init-level error-message controls — sent only when set, so the SDK defaults stay untouched.
    ...(config._suppressErrorAlerts && { suppressErrorAlerts: true }),
    ...(config._loginFailedMessage && { loginFailedMessage: config._loginFailedMessage }),
  };

  let authEE;
  if (config.authType === 'TrustedAuthTokenCookieless' || config.authType === 'TrustedAuthToken') {
    authEE = init({
      ...base,
      authType: AuthType[config.authType],
      autoLogin: config.trustedAuth?.autoLogin ?? true,
      getAuthToken: () => sdkGetAuthToken(config),
    });
  } else {
    authEE = init({ ...base, authType: AuthType[config.authType] ?? AuthType.None });
  }
  bindAuthStatus(authEE);
}

// init() returns the SDK's auth event emitter. AuthStatus.FAILURE fires when a session can't be
// established — the real signal for "token minted but ThoughtSpot won't log the iframe in" (which
// EmbedEvent.AuthFailure does NOT cover). Bind listeners once: initSDK re-runs on every config
// change, and the emitter is effectively a singleton, so re-.on()-ing would stack duplicate handlers.
let _boundAuthEE = null;
function bindAuthStatus(authEE) {
  if (!authEE || typeof authEE.on !== 'function' || authEE === _boundAuthEE) return;
  _boundAuthEE = authEE;
  authEE.on(AuthStatus.FAILURE, (reason) => {
    const type = typeof reason === 'string' ? reason : (reason?.type || reason?.failureType || '');
    if (window.__onAuthStatus) window.__onAuthStatus('FAILURE', type);
  });
  const onOk = () => { if (window.__onAuthStatus) window.__onAuthStatus('SUCCESS'); };
  authEE.on(AuthStatus.SDK_SUCCESS, onOk);
  authEE.on(AuthStatus.SUCCESS, onOk);
}

/**
 * Create and render a ThoughtSpot embed component into #ts-embed-container.
 *
 * @param {string} section   One of: 'search' | 'spotter' | 'liveboard' | 'viz' | 'fullapp'
 * @param {object} config    The TS_CONFIG object
 * @param {{
 *   onDone:  () => void,
 *   onError: (msg: string) => void,
 *   onSoftError?: (msg: string) => void,  // an Error after load that leaves the embed usable (toast, not overlay)
 *   onEvent: (type: string, data: any) => void,
 * }} callbacks
 * @param {{
 *   hiddenActions?: string[],
 *   disabledActions?: string[],
 *   disabledActionReason?: string,
 *   customActions?: object[],
 * }} options
 * @returns {object}  The embed instance (so the caller can call .destroy() later)
 */
/** Pull the AuthFailureType (SDK | NO_COOKIE_ACCESS | EXPIRY | IDLE_SESSION_TIMEOUT | OTHER)
 * out of an EmbedEvent.AuthFailure payload, tolerating the SDK's shape variation. '' if absent. */
function _authFailureType(e) {
  const d = e?.data ?? e;
  if (typeof d === 'string') return d;
  if (d && typeof d === 'object') return d.type || d.failureType || d.reason || '';
  return '';
}

// How long after EmbedEvent.Load an Error still counts as a render failure (data/answer loading).
const LOAD_SETTLE_MS = 8000;
// Errors that mean the object itself can't be shown: these replace the embed even after load.
const OBJECT_ERROR_RE = /WORKSHEET_ID_NOT_FOUND|LIVEBOARD_ID_MISSING|INIT_ERROR|switch org|does not have access|not authorized|insufficient privileges|invalid data source|not found/i;

/** Extract a concise, readable message from a ThoughtSpot SDK EmbedEvent.Error payload. */
function _extractErrorMessage(e) {
  // The SDK ships the error under different shapes across versions: the payload itself,
  // e.data (postMessage events surface as { type, data }), or e.error. Unwrap to the node
  // that actually holds the GraphQL detail before reading from it.
  const node = e?.data ?? e?.error ?? e ?? {};
  // GraphQL API errors ship as an array in .error or .message
  const graphqlErrors = (Array.isArray(node.error) && node.error) || (Array.isArray(node.message) && node.message) || null;
  if (graphqlErrors && graphqlErrors.length) {
    const first = graphqlErrors[0];
    const text = first?.message ?? (typeof first === 'string' ? first : JSON.stringify(first));
    const path = first?.path?.[0];
    const code = node.code ?? first?.extensions?.code;
    let out = text;
    if (path) out += ` (${path})`;
    if (code && code !== 'GRAPHQL_API_ERRORS') out = `[${code}] ${out}`;
    if (graphqlErrors.length > 1) out += ` (+${graphqlErrors.length - 1} more)`;
    // Known actionable patterns — match against the full payload so we catch nested detail.
    const raw = `${text} ${path ?? ''} ${JSON.stringify(node)}`;
    if (/does not have access|not authorized|unauthorized|insufficient privileges/i.test(raw) || code === '13058') {
      const guid = raw.match(/(?:id|guid)["':\s]+([0-9a-f-]{36})/i)?.[1] ?? '';
      return `You don't have access to this object${guid ? ' (' + guid + ')' : ''}. Ask a ThoughtSpot admin to share the Liveboard with your user or group, then reconnect. If you switched orgs, re-pick the object — GUIDs are org-specific.`;
    }
    if (/Invalid data source guid|invalid data source/i.test(raw)) {
      const guid = raw.match(/guid["':\s]+([0-9a-f-]{36})/i)?.[1] ?? '';
      return `Invalid data source GUID${guid ? ' (' + guid + ')' : ''}. GUIDs are org-specific — if you switched orgs open Settings and update the IDs.`;
    }
    if (/setMultipleParameterOverride|Invalid ContextRequest/i.test(raw)) {
      return 'Runtime parameter rejected — the parameter name does not exist on this Liveboard, or is empty. Check the Runtime parameters section.';
    }
    return out;
  }
  // No GraphQL array — fall back to any plain-string message we can find.
  const msg = [node.message, node.errorMessage, e?.message].find(m => typeof m === 'string' && m.trim());
  return msg ?? JSON.stringify(e);
}

/**
 * New Spotter experience (SDK 1.53+, cluster 26.11+). The Display options store the experience as the
 * enum KEY ('SPOTTER_2026_11') and "Open Spotter panel on load" / "Show starter prompts" as top-level booleans;
 * the SDK wants the enum VALUE and the booleans nested in spotterChatConfig. An unknown key is dropped (own keys only,
 * so a shared link's 'constructor' can't resolve to Object) — the SDK would silently fall back anyway.
 */
function mapSpotterFlags(flags) {
  if (!('spotterExperienceVersion' in flags) && !('openSpotterOnLiveboardByDefault' in flags) && !('enableStarterPrompts' in flags)) return flags;
  const { spotterExperienceVersion: ver, openSpotterOnLiveboardByDefault: open, enableStarterPrompts: starter, ...rest } = flags;
  const known = typeof ver === 'string' && Object.prototype.hasOwnProperty.call(SpotterExperienceVersion, ver);
  const chat = {
    ...(typeof open === 'boolean' && { openSpotterOnLiveboardByDefault: open }),
    ...(typeof starter === 'boolean' && { enableStarterPrompts: starter }),
  };
  return {
    ...rest,
    ...(known && { spotterExperienceVersion: SpotterExperienceVersion[ver] }),
    ...(Object.keys(chat).length && { spotterChatConfig: chat }),
  };
}

export function doRender(section, config, callbacks, options = {}) {
  const { onDone, onError, onEvent, onSoftError } = callbacks;
  // Set a few seconds after EmbedEvent.Load. From then on an Error is almost always from something the
  // user did inside the embed (a menu item, a dialog's API call), not a failed render, so it must not
  // replace a working embed with "Could not render". Object-level errors stay fatal (OBJECT_ERROR_RE).
  let settledAt = 0;
  const { hiddenActions = [], disabledActions = [], disabledActionReason = '', customActions = [], runtimeParameters = [], flags: flagsIn = {}, spotterQuery, starterQuestions = [] } = options;
  // exposeTranslationIDs is a per-embed ViewConfig flag (LiveboardViewConfig/SearchBarViewConfig, SDK 1.37.0+),
  // NOT a customizations.content key — putting it in init() is silently ignored. Merge it into the flags
  // that every embed constructor spreads, so it applies across all embed types.
  // disabledActionReason is likewise a base ViewConfig option (the hover tooltip for every disabled action),
  // so fold it in here too — a fresh object each time, never mutating the caller's state.flags reference.
  const flags = mapSpotterFlags({
    ...(config._exposeTranslationIDs ? { ...flagsIn, exposeTranslationIDs: true } : flagsIn),
    ...(disabledActionReason ? { disabledActionReason } : {}),
  });
  // Custom sample questions in ThoughtSpot's own starter-prompt pills (SDK 1.53+ / 26.10+): they replace
  // the backend-generated "Search" pill questions (TS shows the first 4). Implies enableStarterPrompts —
  // an unset starterPrompts.enable leaves the surface off. Only drawn by the Spotter 3 / new-experience UI.
  if ((section === 'spotter' || section === 'spotter-audience') && starterQuestions.length) {
    flags.spotterChatConfig = {
      ...(flags.spotterChatConfig || {}),
      enableStarterPrompts: true,
      starterPrompts: { enable: true, quick: { questions: starterQuestions.slice(0, 4).map(prompt => ({ prompt })) } },
    };
  }
  // Drop any parameter rows with an empty name — a blank entry causes ThoughtSpot's
  // Pinboard__setMultipleParameterOverride to return "Invalid ContextRequest".
  const validParams = runtimeParameters.filter(p => p.name && String(p.name).trim() !== '');
  const rtParams = validParams.length ? validParams : undefined;

  // fullHeight grows the embed to its full content height (no internal scrollbar — the host
  // scrolls). Pair it with lazyLoadFullHeight so tiles load as they scroll into view (not all at
  // once) and a minimumHeight floor so short/empty boards still fill the stage. Only applied to
  // LiveboardEmbed / AppEmbed, the two embed types that support fullHeight.
  const fhExtra = flags.fullHeight
    ? { lazyLoadFullHeight: true, minimumHeight: flags.minimumHeight || 600 }
    : {};

  // Options every constructor shares. Spread FIRST, so the section's own options and then `flags`
  // can still override them exactly as when each constructor listed them inline.
  const common = {
    frameParams: {},
    ...(config._hideAlerts && { showAlerts: false }), // S74: per-embed ViewConfig; true is the SDK default
    hiddenActions,
    disabledActions,
    ...(rtParams && { runtimeParameters: rtParams }),
  };

  let embed;
  let aiHighlightsFired = false; // 'ai-highlights' nav option fires HostEvent.AIHighlights once per render

  switch (section) {
    case 'search':
      embed = new SearchEmbed('#ts-embed-container', {
        ...common,
        collapseDataSources: true,
        dataSources: [config.worksheetId],
        ...(config.searchTokenString && {
          searchOptions: {
            searchTokenString: config.searchTokenString,
            executeSearch: config.executeSearch,
          },
        }),
        ...flags,
      });
      break;

    case 'spotter':
    case 'spotter-audience':
      // Audience builder adds its own ANSWER/PRIMARY "Create audience" button (app.js passes it in
      // customActions). Plain Spotter is unchanged: it takes no custom actions.
      embed = new SpotterEmbed('#ts-embed-container', {
        ...common,
        ...(section === 'spotter-audience' && { customActions }),
        worksheetId: config.worksheetId,
        ...flags,
      });
      break;

    case 'viz':
      if (config.answerId) {
        // A standalone saved Answer cannot be embedded via LiveboardEmbed (per the Visual
        // Embed SDK: "You cannot embed a saved answer as an individual visualization"). It
        // loads in a SearchEmbed via the answerId prop; hideSearchBar keeps it presentation-
        // only so it reads like a single viz rather than a live search session.
        embed = new SearchEmbed('#ts-embed-container', {
          ...common,
          customActions,
          ...flags,
          answerId: config.answerId,     // after ...flags — a shared link must not re-point it
          hideSearchBar: true,
        });
        break;
      }
      // A viz on a Liveboard: the same LiveboardEmbed as below, plus vizId.
      // falls through
    case 'liveboard':
    case 'liveboard-custom':
    case 'ai-highlights':
    case 'drillthrough':
    case 'custom-columns':
    case 'personal-copy':
      // Read-only + Edit Columns IS the Table view: one tile as a native table (SearchEmbed). app.js
      // reads the tile first and passes _colsTile; the Liveboard is never rendered for this section.
      if (section === 'custom-columns' && config._colsTile) {
        if (!config._colsTile.modelId) { onError('Edit Columns: the tile has not been read yet.'); return null; }
        // The SDK merges a per-embed customCSS over init()'s SHALLOWLY, so this embed's rules_UNSTABLE
        // would replace the user's Custom-styles rules — spread those in first, then the title rules.
        const initCSS = config._customStyles?.customCSS || {};
        embed = new SearchEmbed('#ts-embed-container', {
          ...common,
          customActions,
          ...flags,
          // After ...flags — a shared link must not re-point the data source or the query.
          // visibleActions is an allowlist: only the "Edit Columns" button shows (verified live,
          // 26.11.0.cl). The SDK refuses visibleActions alongside a hiddenActions ARRAY, so both
          // lists are cleared to undefined, not [].
          hiddenActions: undefined,
          disabledActions: undefined,
          visibleActions: [config._colsTile.actionId],
          customizations: { style: { customCSS: { ...initCSS, rules_UNSTABLE: { ...initCSS.rules_UNSTABLE, ...config._colsTile.titleRules } } } },
          dataSources: [config._colsTile.modelId],
          searchOptions: { searchTokenString: config._colsTile.tokens, executeSearch: true },
          hideSearchBar: true,
          hideDataSources: true,
          forceTable: true,
        });
        break;
      }
      embed = new LiveboardEmbed('#ts-embed-container', {
        ...common,
        liveboardV2: true,
        isLiveboardMasterpiecesEnabled: true,
        customActions,
        ...fhExtra,
        ...flags,
        // The ids go LAST: `flags` comes from the shared link, and a stray `liveboardId`/`vizId`
        // key in it must not be able to redirect the embed away from the picked object. vizId is
        // pinned for 'viz' only — the plain Liveboard sections leave a flags vizId alone, and the
        // code generator in app.js mirrors exactly that per-section pinning.
        liveboardId: config.liveboardId,
        ...(section === 'viz' && { vizId: config.vizId }),
        // The two restrictive sections: an ALLOWLIST of buttons, pinned after ...flags (S29). The SDK
        // refuses visibleActions alongside a hiddenActions ARRAY, so those are cleared to undefined.
        // The allowlist is UI, not security.
        ...(config._visibleActions && { hiddenActions: undefined, disabledActions: undefined, visibleActions: config._visibleActions }),
        ...(section === 'personal-copy' && { hideLiveboardHeader: true }),
      });
      break;

    case 'fullapp': {
      const appFlags = { ...flags };
      if (appFlags.pageId && typeof appFlags.pageId === 'string') {
        appFlags.pageId = Page[appFlags.pageId] ?? Page.Home;
      }
      embed = new AppEmbed('#ts-embed-container', {
        ...common,
        showPrimaryNavbar: false,
        pageId: Page.Home,
        modularHomeExperience: true,
        customActions,
        ...fhExtra,
        ...appFlags,
      });
      break;
    }

    default:
      onError(`Unknown section: ${section}`);
      return null;
  }

  if (window.__TS_PLAYGROUND_PROBE) window.__lastEmbed = embed; // headless probes read its viewConfig
  embed
    .on(EmbedEvent.AuthInit, () => {
      onEvent('AuthInit', 'Auth initialized');
    })
    .on(EmbedEvent.EmbedListenerReady, () => {
      onDone();
      onEvent('EmbedListenerReady', 'Embed container ready');
    })
    .on(EmbedEvent.Load, () => {
      onDone();
      if (!settledAt) settledAt = Date.now() + LOAD_SETTLE_MS;
      onEvent('Load', 'Embed loaded successfully');
      // Bridge from AI Insights: once Spotter loads, run the natural-language question.
      // We send the NL query (not the resolved search tokens, which aren't a valid
      // searchTokenString) — Spotter is the engine that turns NL into a real answer.
      if ((section === 'spotter' || section === 'spotter-audience') && spotterQuery) {
        setTimeout(() => {
          try {
            embed.trigger(HostEvent.SpotterSearch, { query: spotterQuery, executeSearch: true });
            onEvent('HostEvent', `SpotterSearch: "${spotterQuery}"`);
          } catch (e) {
            onEvent('HostEvent', `✗ SpotterSearch: ${e.message}`);
          }
        }, 700);
      }
    })
    .on(EmbedEvent.LiveboardRendered, () => {
      onDone();
      onEvent('LiveboardRendered', 'Liveboard rendered');
      // AI Highlights nav option: once the board has painted, open the AI Highlights panel.
      // Fire once per embed instance — LiveboardRendered also re-fires on tab / filter changes.
      if (section === 'ai-highlights' && !aiHighlightsFired) {
        aiHighlightsFired = true;
        try {
          embed.trigger(HostEvent.AIHighlights);
          onEvent('HostEvent', 'AIHighlights triggered');
        } catch (e) {
          onEvent('HostEvent', `✗ AIHighlights: ${e.message}`);
        }
      }
    })
    .on(EmbedEvent.NoCookieAccess, () => {
      onDone();
      onError('__NO_COOKIE__');
      onEvent('NoCookieAccess', '⚠ Third-party cookies blocked — enable cookies or use a different auth type');
    })
    .on(EmbedEvent.AuthExpire, () => {
      // The token lapsed; the SDK now calls getAuthToken to refresh it. Informational only —
      // a refresh that actually fails surfaces separately as AuthFailure below.
      onEvent('AuthExpire', 'Auth token expired — refreshing via getAuthToken');
    })
    .on(EmbedEvent.AuthFailure, (e) => {
      // Terminal: the embed could not establish/keep a ThoughtSpot session (rejected or expired
      // token, blocked cookies, idle timeout). TS renders its OWN "Not logged in" page inside the
      // iframe — surface the app's styled overlay instead of leaving that bare page showing.
      onDone();
      onError('__AUTH_FAILURE__');
      const type = _authFailureType(e);
      onEvent('AuthFailure', `⚠ Auth failed${type ? ` (${type})` : ''} — the embed has no ThoughtSpot session`);
    })
    .on(EmbedEvent.Error, (e) => {
      let msg = _extractErrorMessage(e);
      // Right-clicking a viz outside a code-based action's metadataIds.vizIds makes ThoughtSpot emit
      // VIZ_ACTION_FILTER_VALIDATION (verified live, 26.8.0.cl) — the action being correctly withheld,
      // not a render failure. Treating it as fatal replaced the whole board with "Could not render".
      if (/VIZ_ACTION_FILTER_VALIDATION/.test(`${msg} ${JSON.stringify(e ?? {})}`)) {
        onEvent('CustomAction', `ℹ scoped action not offered on this viz — ${msg}`);
        return;
      }
      const raw = `${msg} ${JSON.stringify(e ?? {})}`;
      if (settledAt && Date.now() >= settledAt && onSoftError && !OBJECT_ERROR_RE.test(raw)) {
        onEvent('Error', `⚠ ${msg} (after load: the embed stays up)`);
        onSoftError(msg);
        return;
      }
      onError(msg);
      onEvent('Error', msg);
    })
    .on(EmbedEvent.Data, (payload) => {
      onEvent('Data', 'Data payload received');
      if (window.__onData) window.__onData(payload, section);
    })
    .on(EmbedEvent.SpotterQueryTriggered, (payload) => {
      if (section !== 'spotter-audience') return;
      const p = payload?.data ?? payload;
      onEvent('SpotterQueryTriggered', `"${String(p?.prompt ?? '').slice(0, 200)}"`);
      if (window.__onSpotterQuery) window.__onSpotterQuery(p);
    })
    .on(EmbedEvent.SpotterData, () => {
      // Spotter replied with TEXT (e.g. "no stores in Texas") — no answer to build an audience from.
      if (section === 'spotter-audience' && window.__onSpotterText) window.__onSpotterText();
    })
    .on(EmbedEvent.FilterChanged, (payload) => {
      onEvent('FilterChanged', JSON.stringify(payload?.data ?? payload, null, 2));
      // Notify app.js so the website's custom filter dropdowns can reconcile with in-TS changes.
      if (window.__onFilterChanged) window.__onFilterChanged(payload);
    })
    .on(EmbedEvent.CustomAction, (payload) => {
      onEvent('CustomAction', JSON.stringify(payload?.data ?? payload, null, 2));
      // Notify app.js to display in the custom action panel
      if (window.__onCustomAction) window.__onCustomAction(payload);
    })
    .on(EmbedEvent.Alert, (payload) => {
      // The editor's "Changes saved" toast arrives here (there is no EmbedEvent.Save for a Liveboard edit).
      if (section === 'personal-copy') onEvent('Alert', JSON.stringify(payload?.data ?? payload));
    })
    .on(EmbedEvent.VizPointClick, (payload) => {
      // A click on a data point in any viz. Carries clickedPoint.selectedAttributes[] and
      // .selectedMeasures[] ({ value, column: { name } }) — the raw payload is forwarded so
      // app.js can read those directly and turn a click into a drill-through.
      // Gated on config._vizPointClick (set only for the drill-through demo with drill enabled):
      // while this event is subscribed a LEFT click fires the host event and ThoughtSpot shows NO
      // menu of its own (verified live on 26.8.0.cl), so subscribing it on every embed would
      // silently take left-click away from plain Liveboard/Viz/Search embeds.
      if (!config._vizPointClick) return;
      if (window.__onVizPointClick) window.__onVizPointClick(payload);
    })
    .on(EmbedEvent.Save, (payload) => {
      // Fires when a user clicks Save inside the embed. ThoughtSpot has NO server-side
      // "object saved" webhook — this client-side event is the near-real-time equivalent a
      // host app uses to react to saves (e.g. sync the new GUID/TML into its own store).
      onEvent('Save', JSON.stringify(payload?.data ?? payload, null, 2));
      if (window.__onSave) window.__onSave(payload);
    });

  embed.render();
  return embed;
}

export { HostEvent, Action, RuntimeFilterOp, CustomActionsPosition, CustomActionTarget };
