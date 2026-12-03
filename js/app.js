/**
 * app.js — playground controller.
 *
 * Wires the connection bar, embed rail, render flow, the single contextual
 * inspector (which replaces the old gear + advanced panels), the full SDK-code
 * view, the event log, and reset. State lives in
 * state.js; SDK calls go through embed.js; REST discovery through discovery.js;
 * the trusted-auth token playground lives in auth.js.
 */

import { initSDK, mintTrustedToken, doRender, HostEvent, Action, RuntimeFilterOp, CustomActionsPosition, CustomActionTarget } from './embed.js';
import { getState, setState, subscribe, loadState, resetState, getHostSource, holdHostPersist, isHttpUrl } from './state.js';
import * as Discovery from './discovery.js';
import { openAuthModal, buildTrustedAuthConfig, seedAuthHooks } from './auth.js';
import { fetchAllRows, groupStatements, downloadStatementsPdf } from './invoice-pdf.js';
import { groupInvoices, downloadInvoicesPdf } from './invoice-pdf-2.js';
import { renderSpotterMcpChat } from './spotter-mcp.js';
import { splitTileQuery, orderColumns, tileTokenString, tileFromTml, findTileViz, tableVizsFromTml, readColPrefs, writeColPrefs, hasColPrefs, listColPrefs, openColumnsDialog, CC_TITLE_RULES, GUID_RE, userGuidFromPayload } from './custom-columns.js';
import { pcCacheKey, findOrCreateCopy, deleteCopy as deleteUserCopy } from './personal-copy.js';

// ── Embed catalogue ──────────────────────────────────────────────────────────
const EMBEDS = [
  { id: 'search',           name: 'Search Data',       cls: 'SearchEmbed',    needs: 'worksheet' },
  { id: 'spotter',          name: 'Spotter AI',        cls: 'SpotterEmbed',   needs: 'worksheet' },
  { id: 'spotter-audience', name: 'Audience builder',  cls: 'SpotterEmbed',   needs: 'worksheet', parent: 'spotter' },
  { id: 'liveboard',        name: 'Liveboard',         cls: 'LiveboardEmbed', needs: 'liveboard' },
  { id: 'liveboard-custom', name: 'Custom Liveboard',  cls: 'LiveboardEmbed', needs: 'liveboard' },
  { id: 'custom-columns',   name: 'Read-only + Edit Columns', cls: 'SearchEmbed', needs: 'liveboard', parent: 'liveboard-custom' },
  { id: 'personal-copy',    name: 'Personal copy',     cls: 'LiveboardEmbed', needs: 'liveboard', parent: 'liveboard-custom' },
  { id: 'ai-highlights',    name: 'AI Highlights',     cls: 'LiveboardEmbed', needs: 'liveboard' },
  { id: 'viz',              name: 'Single Viz',        cls: 'LiveboardEmbed', needs: 'viz' },
  { id: 'drillthrough',     name: 'Drill-through',     cls: 'LiveboardEmbed', needs: 'liveboard' },
  { id: 'fullapp',          name: 'Full App',          cls: 'AppEmbed',       needs: 'none' },
  { id: 'ai-insights',      name: 'AI Insights (REST)',cls: 'Spotter REST',   needs: 'worksheet' },
  { id: 'spotter-chat',     name: 'Spotter Chat (MCP)',cls: 'Spotter MCP',    needs: 'none' },
];
const META = Object.fromEntries(EMBEDS.map(e => [e.id, e]));

// Rail grouping — mirrors how the SDK families the surfaces: the three search-driven
// embeds, the four LiveboardEmbed flavours, and the two whole-app / no-iframe options.
const RAIL_GROUPS = [
  { label: 'Search & AI',  ids: ['search', 'spotter', 'spotter-audience', 'spotter-chat'] },
  { label: 'Liveboards',   ids: ['liveboard', 'liveboard-custom', 'custom-columns', 'personal-copy', 'ai-highlights', 'viz', 'drillthrough'] },
  { label: 'App & REST',   ids: ['fullapp', 'ai-insights'] },
];

// Plain-English "what does this do" blurbs shown on hover over each rail item.
const EMBED_BLURBS = {
  search:           'Full search experience — build a query against a Worksheet/Model and get an auto-charted answer.',
  spotter:          'Conversational AI analyst — ask a question, then keep asking follow-ups in a chat-style session.',
  'spotter-audience': 'Part of Spotter AI: ask for a list (e.g. unique products sold in Michigan), then “Create audience” hands your app the answer’s search tokens, SQL and ID list — no Save needed.',
  liveboard:        'Embed a full interactive Liveboard (dashboard) with all its tiles, filters, and tabs.',
  'liveboard-custom':'A Liveboard driven by your own website-native filter bar, from outside the iframe.',
  'custom-columns': 'Part of Custom Liveboard: a Liveboard table tile as a read-only native Table view. Its one “Edit Columns” button lets each user hide and reorder columns, saved per user in your database.',
  'personal-copy':  'Part of Custom Liveboard: each user gets their own copy of the Liveboard, editable with only Edit and Save, so they change the table’s columns natively. Their copy loads on return.',
  'ai-highlights':  'Render a Liveboard, then surface AI-generated “Key Highlights” narratives over it.',
  viz:              'Embed a single visualization from a Liveboard — or one standalone Answer — on its own.',
  fullapp:          'Embed the entire ThoughtSpot app — nav bar, search, Liveboards, the works.',
  'ai-insights':    'Headless Spotter over REST — you render the AI answer cards yourself, with no ThoughtSpot iframe.',
  drillthrough:     'Summary → detail. A point click opens a filtered detail Liveboard; a column-scoped action opens your own paged grid of event-grain rows.',
  'spotter-chat':   'Your own chat UI over the Spotter 3 MCP server — streamed prose with vendor terms relabelled, answers as embedded charts.',
};

// Menu actions offered in the "Modify actions" panel, listed per section.
// A Liveboard has TWO independent download surfaces, each with its own Action ID:
//   • Liveboard-level — the whole-board Download button (DownloadLiveboard + the format
//     sub-actions surfaced in the Download modal once the multi-format flags are on).
//   • Answer/viz-level — the Download item inside an individual visualization's "…" menu
//     (Download / DownloadAsPdf / DownloadAsCsv / DownloadAsXlsx).
// Hiding the viz-level set disables export on the Answers INSIDE the board while the
// Liveboard-level Download keeps working — exactly the "disable export on the answers in
// the liveboard, keep liveboard export" ask. See ACTION_HINTS for the per-row scope.
const LB_DOWNLOAD_ACTIONS = ['DownloadLiveboard', 'DownloadLiveboardAsContinuousPDF',
  'DownloadLiveboardAsA4Pdf', 'DownloadLiveboardAsCsv', 'DownloadLiveboardAsXlsx'];
const VIZ_DOWNLOAD_ACTIONS = ['Download', 'DownloadAsPdf', 'DownloadAsCsv', 'DownloadAsXlsx'];
// SearchEmbed: every SDK Action that applies to the Search / Answer page, grouped by the surface it
// sits on (names checked against the SDK 1.55.0 Action enum, 2026-12-03). Rows render under these
// group headings; sectionActions() drops any name the loaded SDK's Action enum lacks.
const ACTION_GROUPS = {
  search: [
    ['Data panel', ['ChooseDataSources', 'CollapseDataSources', 'CollapseDataPanel',
      'AddDataPanelObjects', 'AddFormula', 'AddParameter', 'AddColumnSet', 'AddQuerySet']],
    ['Answer toolbar & ⋯ menu', ['Save', 'MakeACopy', 'Share', 'Pin', 'Present', 'AddToFavorites',
      'SpotIQAnalyze', 'ShowUnderlyingData', 'QueryDetailsButtons', 'AnswerChartSwitcher', 'Monitor', 'CreateMonitor',
      'ShowVersionHistory', 'EnableVersionControl', 'DisableVersionControl',
      'SwitchToNewChartExperience', 'SwitchToClassicChartExperience', 'DisableChipReorder']],
    ['Download', [...VIZ_DOWNLOAD_ACTIONS, 'DownloadAsPng']],
    ['TML', ['TML', 'ExportTML', 'EditTML', 'UpdateTML']],
    ['Sync & publish', ['SyncToSheets', 'SyncToOtherApps', 'ManagePipelines', 'Publish', 'ManagePublishing', 'Unpublish']],
    ['Right-click (data point)', ['DrillDown', 'DrillInclude', 'DrillExclude', 'CopyToClipboard']],
    ['Axis / column menu', ['AxisMenuAggregate', 'AxisMenuCompare', 'AxisMenuConditionalFormat', 'AxisMenuFilter',
      'AxisMenuGroup', 'AxisMenuMerge', 'AxisMenuNumberFormat', 'AxisMenuPosition', 'AxisMenuRemove',
      'AxisMenuRename', 'AxisMenuSort', 'AxisMenuTextWrapping', 'AxisMenuTimeBucket']],
    ['Chart settings (new chart experience)', ['ChartTypeSettings', 'AxisSettings', 'ColumnSettings', 'DataLabelSettings',
      'DisplaySettings', 'LayoutSettings', 'LegendSettings', 'TooltipSettings', 'QuerySettings', 'CustomSettings',
      'MuzeAiSettings', 'RAnalysisSettings']],
    ['Edit', ['Edit']],
  ],
};
const ACTIONS = {
  search:   ACTION_GROUPS.search.flatMap(([, names]) => names),
  spotter:  ['Share', 'Pin', 'SpotIQAnalyze', 'QuickSearchPill', 'DeepAnalysisPill', 'DataLiteracyPill'],
  liveboard: [...LB_DOWNLOAD_ACTIONS, ...VIZ_DOWNLOAD_ACTIONS,
    'Edit', 'MakeACopy', 'Share', 'Pin', 'Explore', 'DrillDown', 'ShowUnderlyingData', 'LiveboardInfo', 'LiveboardUsers', 'SpotIQAnalyze', 'AskAi', 'SpotterOnLiveboard', 'EditLiveboard', 'EditVisualization', 'PersonalizedViewsDropdown', 'AddToFavorites'],
  viz:      [...VIZ_DOWNLOAD_ACTIONS, 'Share', 'Pin', 'Explore', 'DrillDown', 'ShowUnderlyingData', 'SpotIQAnalyze'],
  fullapp:  [...LB_DOWNLOAD_ACTIONS, ...VIZ_DOWNLOAD_ACTIONS,
    'Edit', 'MakeACopy', 'Share', 'Pin', 'Explore', 'DrillDown', 'ShowUnderlyingData', 'LiveboardInfo', 'LiveboardUsers', 'SpotIQAnalyze', 'AskAi', 'SpotterOnLiveboard', 'EditLiveboard', 'EditVisualization', 'PersonalizedViewsDropdown', 'AddToFavorites'],
};
ACTIONS['liveboard-custom'] = ACTIONS.liveboard;
ACTIONS['ai-highlights'] = ACTIONS.liveboard;
ACTIONS['drillthrough'] = ACTIONS.liveboard;
ACTIONS['spotter-audience'] = ACTIONS.spotter;

// Per-action scope tooltips for the "Modify actions" rows (which surface to hover title).
const ACTION_HINTS = {
  AddDataPanelObjects: 'Data panel: the whole “+ Add” button (Formula, Parameter, Input Table, Column set, Query set). Hide this to remove the button, not the five items one by one.',
  AddFormula: 'Data panel “+ Add” menu: Formula.',
  AddParameter: 'Data panel “+ Add” menu: Parameter.',
  AddColumnSet: 'Data panel “+ Add” menu: Column set.',
  AddQuerySet: 'Data panel “+ Add” menu: Query set.',
  ChooseDataSources: 'Search page: the Choose sources button (switch the data source).',
  CollapseDataPanel: 'Search page: the icon that collapses the data panel.',
  CollapseDataSources: 'Search page: the icon that collapses the data sources panel.',
  QuickSearchPill: 'Starter-prompt pill “Search” under the Spotter input. Only drawn when starter prompts are on (Spotter 3 chat interface or the new Spotter experience). Hide only — Disable leaves the pill clickable.',
  DeepAnalysisPill: 'Starter-prompt pill “Deep analysis” under the Spotter input. Only drawn when starter prompts are on. Hide only — Disable leaves the pill clickable.',
  DataLiteracyPill: 'Starter-prompt pill “Know your data” under the Spotter input. Only drawn when starter prompts are on. Hide only — Disable leaves the pill clickable.',
  PersonalizedViewsDropdown: 'Liveboard-level: the "Select view" (Personalized Views) dropdown at the left of the filter chips.',
  AddToFavorites: 'The Favorite star. Hide/disable only — the SDK has no HostEvent to toggle a favorite.',
  DownloadLiveboard: 'Liveboard-level: the whole-board Download button. Leave visible to keep Liveboard exports working.',
  DownloadLiveboardAsContinuousPDF: 'Liveboard-level: the Continuous-PDF option in the Download modal (needs “Enable continuous PDF” on).',
  DownloadLiveboardAsA4Pdf: 'Liveboard-level: the paginated A4-PDF option in the Download modal.',
  DownloadLiveboardAsCsv: 'Liveboard-level: the CSV option in the Download modal (needs “Enable XLSX + CSV download” on).',
  DownloadLiveboardAsXlsx: 'Liveboard-level: the XLSX option in the Download modal (needs “Enable XLSX + CSV download” on).',
  Download: 'Answer/viz-level: the Download item in a single visualization’s “…” menu. Hide to disable export on the Answers inside the Liveboard.',
  DownloadAsPdf: 'Answer/viz-level: Download › PDF on an individual Answer/visualization.',
  DownloadAsCsv: 'Answer/viz-level: Download › CSV on an individual Answer/visualization.',
  DownloadAsXlsx: 'Answer/viz-level: Download › XLSX on an individual Answer/visualization.',
  LiveboardUsers: 'Liveboard header: the strip of viewer avatars at the top (people the board is shared with / who have access — “recently visited / social proof”). Hide to remove those faces. Also toggleable in Display options.',
  LiveboardInfo: 'Liveboard header: the “Show Liveboard details” menu item (author + created/updated timestamps). Opens a panel; not shown inline on the board.',
  MakeACopy: 'Liveboard header ⋯ menu: the “Make a copy” item that lets a viewer duplicate the whole board into their own editable copy. Hide to stop end users cloning the board.',
  ShowUnderlyingData: 'Right-click menu: “Show underlying data”. Hiding it here applies to the WHOLE embed (every viz on the board). To hide it on only specific visualizations, pin them in the Drill-through panel and use its “Hide "Show underlying data" too” toggle (a per-tile CSS rule).',
  SpotterOnLiveboard: 'New Spotter experience (26.11): the Spotter button in the Liveboard header. Hide to remove the Spotter side panel entirely; disable to grey the button out. Needs SDK 1.53.0+.',
  EditLiveboard: 'Edit on the Liveboard itself (header Edit), separately from per-visualization edit. Action.Edit still covers both. Entering edit mode closes the new Spotter panel. Needs SDK 1.54.0+.',
  EditVisualization: 'Edit on an individual visualization (its ⋯ menu), separately from Liveboard edit. Action.Edit still covers both. Needs SDK 1.54.0+.',
  AskAi: 'The Spotter / “Ask AI” icon on a Liveboard or full app (SDK enum: Action.AskAi — there is no Action.Spotter). Disable it to grey the icon out; set a Disabled-action reason below for the “premium service, contact…” hover message.',
};

// SpotterExperienceVersion enum KEYS offered in the "Spotter experience" dropdown ('Standard' = omit the
// option). embed.js maps the key to the enum value; add a key here when the SDK ships a new version.
const SPOTTER_VERSIONS = ['Standard', 'SPOTTER_2026_11'];

// Per-embed display flags (the old gear schema, kept as-is but now in the inspector).
const DISPLAY = {
  search: [
    ['collapseDataSources', 'Collapse data panel', true],
    ['hideDataSources', 'Hide data panel', false],
    ['enableSearchAssist', 'Search assist', false],
    ['focusSearchBarOnRender', 'Auto-focus search bar', true],
    ['hideResults', 'Hide results', false],
    ['forceTable', 'Force table view', false],
  ],
  spotter: [
    ['disableSourceSelection', 'Disable source switch', false],
    ['hideSourceSelection', 'Hide source selection', false],
    ['hideSampleQuestions', 'Hide sample questions', false],
    ['enableStarterPrompts', 'Show starter prompts', false],
    ['updatedSpotterChatPrompt', 'Spotter 3 chat interface', false],
    ['enablePastConversationsSidebar', 'Chat history sidebar', false],
    ['enableStopAnswerGenerationEmbed', 'Stop-generation button', false],
    ['showSpotterLimitations', 'Show limitations text', false],
    ['spotterExperienceVersion', 'Spotter experience', 'Standard', SPOTTER_VERSIONS],
  ],
  liveboard: [
    ['fullHeight', 'Full height', false],
    ['hideLiveboardHeader', 'Hide header bar', false],
    ['showLiveboardTitle', 'Show title', false],
    ['hideTabPanel', 'Hide tab panel', false],
    ['enableVizTransformations', 'Allow chart changes', false],
    ['isLiveboardCompactHeaderEnabled', 'Compact header', false],
    ['hideIrrelevantChipsInLiveboardTabs', 'Hide irrelevant filter chips', false],
    ['coverAndFilterOptionInPDF', 'PDF cover/filter options', false],
    ['isLiveboardXLSXCSVDownloadEnabled', 'Enable XLSX + CSV download', false],
    ['isContinuousLiveboardPDFEnabled', 'Enable continuous PDF', false],
    ['isLiveboardMasterpiecesEnabled', 'Styling & grouping (Masterpieces)', true],
    ['isEnhancedFilterInteractivityEnabled', 'Enhanced filter interactivity', false],
    ['isCentralizedLiveboardFilterUXEnabled', 'Centralized filter UX (v2)', false],
    ['spotterExperienceVersion', 'Spotter experience', 'Standard', SPOTTER_VERSIONS],
    ['openSpotterOnLiveboardByDefault', 'Open Spotter panel on load', true],
  ],
  viz: [
    ['fullHeight', 'Full height', false],
    ['hideLiveboardHeader', 'Hide header bar', false],
    ['enableVizTransformations', 'Allow chart changes', false],
  ],
  fullapp: [
    ['showPrimaryNavbar', 'Show top nav bar', false],
    ['hideHamburger', 'Hide hamburger', false],
    ['disableProfileAndHelp', 'Hide profile & help', false],
    ['hideObjectSearch', 'Hide object search', false],
    ['pageId', 'Start page', 'Home', ['Home', 'Liveboards', 'Answers', 'Data', 'SpotterPage']],
    ['spotterExperienceVersion', 'Spotter experience', 'Standard', SPOTTER_VERSIONS],
    ['openSpotterOnLiveboardByDefault', 'Open Spotter panel on load', true],
  ],
};

DISPLAY['liveboard-custom'] = DISPLAY.liveboard; // same display flags as liveboard
DISPLAY['spotter-audience'] = DISPLAY.spotter;  // Audience builder is a SpotterEmbed
DISPLAY['ai-highlights'] = DISPLAY.liveboard;    // AI Highlights renders a Liveboard, then triggers HostEvent.AIHighlights
DISPLAY.drillthrough = DISPLAY.liveboard;         // the drill-through demo renders a plain Liveboard as its summary

// Hover descriptions for the display flags above (keyed by flag name; same key = same meaning across sections).
const HINTS = {
  // search
  collapseDataSources: 'Start with the data sources panel collapsed (still expandable by the user).',
  hideDataSources: 'Completely hide the data sources panel on the left.',
  enableSearchAssist: 'Show the guided Search Assist walkthrough for new users.',
  focusSearchBarOnRender: 'Put the cursor in the search bar as soon as the embed loads.',
  hideResults: 'Hide the results chart/table, leaving only the search bar.',
  forceTable: 'Always render results as a table instead of the auto-picked chart.',
  // spotter
  hideSampleQuestions: 'Hide the suggested/sample questions shown before searching (classic Spotter).',
  enableStarterPrompts: 'Show the starter-prompt pills (Search, Deep analysis, Know your data) under the Spotter input; clicking one lists sample questions generated for the model (spotterChatConfig.enableStarterPrompts). Off by default in embeds. Only appears together with “Spotter 3 chat interface” or the new Spotter experience — the classic UI never shows them. Needs SDK 1.51.0+ / cluster 26.8.0.cl+.',
  disableSourceSelection: 'Lock the Spotter data source — visible but not switchable.',
  hideSourceSelection: 'Hide the Spotter data source selector entirely.',
  updatedSpotterChatPrompt: 'Turn on the new Spotter 3 chat interface (updatedSpotterChatPrompt). Off by default — the cluster must have the Spotter 3 experience enabled for this to take effect. Needs SDK 1.45.0+ / cluster 26.2.0.cl+.',
  enablePastConversationsSidebar: 'Show the past-conversations (chat history) sidebar so users can reopen earlier Spotter chats. A Spotter 3 feature; needs SDK 1.46.0+ / cluster 26.3.0.cl+ with chat history enabled on the instance.',
  enableStopAnswerGenerationEmbed: 'Add a “Stop generating” button so users can interrupt an in-progress Spotter answer. Needs SDK 1.48.0+ / cluster 26.5.0.cl+.',
  showSpotterLimitations: 'Show the small Spotter limitations disclaimer beneath the chat input. Off by default. Needs SDK 1.36.0+ / cluster 10.5.0.cl+.',
  // liveboard / viz
  fullHeight: 'Let the embed grow to its full content height instead of scrolling inside a fixed box.',
  hideLiveboardHeader: 'Hide the entire Liveboard header bar (title, filters, actions).',
  showLiveboardTitle: 'Show the Liveboard title even when the header bar is hidden.',
  hideTabPanel: 'Hide the row of Liveboard tabs.',
  enableVizTransformations: 'Allow users to change chart types and tweak visualizations inline.',
  isLiveboardCompactHeaderEnabled: 'Use the slim compact header instead of the tall default one. Required for the chip-hiding option below.',
  hideIrrelevantChipsInLiveboardTabs: 'On multi-tab Liveboards, hide filter chips that don’t apply to the active tab. Needs the compact header on.',
  coverAndFilterOptionInPDF: 'Add checkboxes in Download-as-PDF to include/exclude the cover page and filters page.',
  isLiveboardXLSXCSVDownloadEnabled: 'Add XLSX + CSV to the Liveboard-level Download modal. Without this, the embed shows only PDF. Needs cluster 26.5.0.cl+.',
  isContinuousLiveboardPDFEnabled: 'Add the Continuous-PDF option (one long page matching the on-screen layout) to the Liveboard Download modal. Needs cluster 26.5.0.cl+.',
  isLiveboardMasterpiecesEnabled: 'Enable the new Liveboard styling & grouping (“Masterpieces”) layout. On by default; toggle off to render the classic layout.',
  isEnhancedFilterInteractivityEnabled: 'Enable the enhanced, more responsive filter interactions on the Liveboard.',
  isCentralizedLiveboardFilterUXEnabled: 'New centralized filter UX (v2): one modal to manage all filters. Must also be enabled by ThoughtSpot Support.',
  // fullapp
  showPrimaryNavbar: 'Show the full ThoughtSpot top navigation bar.',
  hideHamburger: 'Hide the hamburger menu in the top-left.',
  disableProfileAndHelp: 'Hide the profile avatar and help menu in the top-right.',
  hideObjectSearch: 'Hide the global object search box in the nav bar.',
  pageId: 'Which page the full-app embed opens on first.',
  // new Spotter experience (Liveboard / full app / Spotter)
  spotterExperienceVersion: 'Load the new Spotter experience (spotterExperienceVersion: SpotterExperienceVersion.SPOTTER_2026_11) — on a Liveboard, a Spotter side panel next to the board. Off (Standard) by default. Needs SDK 1.53.0+ / cluster 26.11.0.cl+ AND an admin to enable it (Admin › ThoughtSpot AI › Choose Spotter 3 Liveboard experience › Liveboard side panel (New)); otherwise it silently falls back to the standard view.',
  openSpotterOnLiveboardByDefault: 'New Spotter experience only: open the Spotter side panel when the Liveboard loads (spotterChatConfig.openSpotterOnLiveboardByDefault, default on). Turn off to load with the panel closed — users open it from the Spotter button. Needs SDK 1.53.0+.',
};

// Runtime-filter operators, scoped by column data type so the UI offers a clean, type-appropriate
// set. Date columns get comparison + between operators (no substring/list ops); text gets equality +
// substring/list ops (no ordering); number gets everything ordered + list. BW* = "between".
const OP_GROUPS = {
  text:   ['EQ', 'NE', 'IN', 'NOT_IN', 'CONTAINS', 'BEGINS_WITH', 'ENDS_WITH'],
  number: ['EQ', 'NE', 'LT', 'LE', 'GT', 'GE', 'BW_INC', 'BW', 'BW_INC_MIN', 'BW_INC_MAX', 'IN', 'NOT_IN'],
  date:   ['EQ', 'NE', 'LT', 'LE', 'GT', 'GE', 'BW_INC', 'BW', 'BW_INC_MIN', 'BW_INC_MAX'],
};
// Human hints for operators whose meaning shifts on dates (LT/GT read as before/after).
const DATE_OP_LABEL = {
  EQ: 'EQ (on)', NE: 'NE (not on)', LT: 'LT (before)', LE: 'LE (on or before)',
  GT: 'GT (after)', GE: 'GE (on or after)', BW_INC: 'BW_INC (between, incl.)', BW: 'BW (between, excl.)',
  BW_INC_MIN: 'BW_INC_MIN (incl. start)', BW_INC_MAX: 'BW_INC_MAX (incl. end)',
};
const opsForType = (t) => OP_GROUPS[t] || OP_GROUPS.text;
// Operators that require exactly two values (min, max). Used to hint/validate in the filter UI.
const RANGE_OPERATORS = new Set(['BW_INC', 'BW', 'BW_INC_MIN', 'BW_INC_MAX']);

// ── Runtime (non-shared) state ────────────────────────────────────────────────
let currentEmbed = null;
let connected = false;
// Monotonic connect ticket. Each connect() takes the next number; after every await it checks that
// it is still the newest attempt (and that the host it captured is still the state's host) before
// writing any of the module globals below. Without it a slow probe of a mistyped host lands after a
// good connection and marks the live session "Unreachable" / fills the pickers with the wrong
// instance's objects. Same fence loadAnswers() uses, widened to the whole connect sequence.
let connectSeq = 0;
let discovered = { worksheets: [], liveboards: [] };
let vizCache = Object.create(null); // null-proto: keys are user-typed ids, so 'constructor' must not hit Object.prototype. liveboardId -> [{id,name}] | null (failed) | undefined (not loaded)
const _vizLoading = new Map(); // liveboardId -> in-flight loadViz promise (callers only use .has(); export awaits the promise)
let answersLoading = false; // a standalone-answer discovery fetch is in flight
let answerList;         // [{id,name}] | null (failed) | undefined (not loaded) — all saved Answers on the instance
let logCount = 0;
let bottomTab = 'log';
const customActionRegistry = {}; // id -> { type, label, webhook, urlTemplate, drillLiveboardId }
// A URL action's template can arrive from a shared #s= link, where state.js sanitizes it by length
// only — so a `javascript:` / `data:` / `vbscript:` / `blob:` template would reach window.open() and
// execute (`noopener` severs the opener, it does not stop script). Resolve against the current
// document so relative / scheme-less templates keep working, and accept ONLY plain http(s).
// Same idiom as the ThoughtSpot-supplied link guard in spotter-mcp.js. Returns '' if refused.
function safeNavUrl(url) {
  try {
    const u = new URL(String(url), location.href);
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
  } catch (_) { /* unparseable → refuse */ }
  return '';
}
// Id of the app-injected "Download invoice pdf" viz-menu action (see buildEmbedCustomActions +
// handleInvoicePdf). Override with window.TS_PDF_ACTION_ID to match a TS-side action id instead.
const PDF_ACTION_ID = window.TS_PDF_ACTION_ID || 'download-invoice-pdf';
// "Download invoice pdf 2" — same flow, but rows are grouped by Invoice Number and drawn in the
// invoice layout (bill-to, meta table, line items, Amount Due, remit-to footer). Lives in its own
// self-contained module, js/invoice-pdf-2.js, so it can be handed to a client as-is.
const PDF2_ACTION_ID = window.TS_PDF2_ACTION_ID || 'download-invoice-pdf-2';
// "Download PDF (auto)" — the ONE PDF action the app injects into the Liveboard menu. At click time it
// reads the Liveboard TML and routes: a Muze Studio / custom-chart tile → the client-side PDF built
// from that tile's rows (the server-rendered PDF doesn't draw custom charts); native charts only →
// the server-side report/liveboard PDF. See handleAutoPdf(). The two ids above stay routable for
// TS-side callback actions that already use them.
const AUTO_PDF_ACTION_ID = window.TS_AUTO_PDF_ACTION_ID || 'download-pdf-auto';
// Id of the app-injected "Date" PRIMARY toolbar button (host-side date filter). Gated by
// state.dateBtn.enabled; the CustomAction dispatcher routes it to openDatePicker().
const DATE_ACTION_ID = '__date_filter';
// Id of the app-injected "Display by" PRIMARY button on a table tile (state.displayBy). The
// dispatcher routes it to openDisplayByPicker(), which switches the view via the configured HostEvent.
const DISPLAY_BY_ACTION_ID = '__display_by';
// The picker's current choice (option value). Module state, reset on every render() — a fresh iframe
// shows the initial view again.
let displayByChoice = '';
// Id of the app-injected "View detail" action for the Drill-through demo. Injected only on the
// drillthrough section and scoped via dataModelIds.modelColumnNames to ONE measure column, so it
// appears in that column's right-click menu and nowhere else. Routed to openDetailPanel().
const DT_ACTION_ID = '__dt_view_detail';
// Id of the companion "View payload" action: same scope as DT_ACTION_ID, but it only shows the raw
// EmbedEvent.CustomAction payload in a side panel, so you can see exactly what ThoughtSpot sends.
const PAYLOAD_ACTION_ID = '__dt_view_payload';
// Read-only + Edit Columns: the section lands on the Table view (a SearchEmbed on one table tile of the
// Liveboard); its one custom action is an ANSWER action that opens the column picker. The tile is state.vizId
// when that is one of the Liveboard's table tiles, else the first (ccPick). Session caches (reset in
// connect()): the Liveboard TML + its table tiles (ccLbs), each tile read once per host|liveboard|viz
// (ccTiles, errors included), the signed-in user per host (ccUsers). ccSeq is the SESSION epoch (bumped by
// connect()): a read from an older session drops its writes. Concurrent reads of one key share a promise
// (ccInflight).
const COLS_ACTION_ID = '__cols_picker';
const AUD_ACTION_ID = 'create-audience'; // Audience builder: ANSWER/PRIMARY button on each Spotter answer
const ccTiles = new Map();   // tileKey -> tileFromTml() result ({ ok:true, … } | { ok:false, error })
const ccTmls = new Map();    // host|liveboard -> exportLiveboardTml() result
const ccLbs = new Map();     // host|liveboard -> { ok:true, name, vizs:[{vizId,name}] } | { ok:false, error }
const ccUsers = new Map();   // host -> { id, name } (successes only: a failed lookup is retried, never cached)
const ccUserErrs = new Map(); // host -> why the last user lookup failed
const pcCopies = new Map();  // host|user|source -> { id, title, created, extra } | { none:true } | { error }  (Personal copy)
const ccInflight = new Map(); // read key -> its promise
const pcInflight = new Map(); // host|source -> find/create promise
let pcArmed = '';            // copy id whose "Reset to original" is armed ('' = none)
let ccSeq = 0;
const ccTileKey = (s, vizId) => `${s.host}|${s.liveboardId}|${vizId}`;
const ccLbKey = (s) => `${s.host}|${s.liveboardId}`;
// The tile the Table view shows: state.vizId if it is a table tile of this Liveboard, else the first one.
function ccPick(s) {
  const lb = ccLbs.get(ccLbKey(s));
  return lb?.ok ? (lb.vizs.find(v => v.vizId === s.vizId) || lb.vizs[0] || null) : null;
}
const ccPrefKey = (s, vizId) => `${s.host}|${ccUsers.get(s.host)?.id || 'anon'}|${vizId}`;
const pcKey = (s) => pcCacheKey(s.host, ccUsers.get(s.host)?.id || '', s.liveboardId);
let editingActionId = null;      // id of the custom action currently loaded into the form for editing
let lastSaved = null;            // { name, guid, at } — most recent EmbedEvent.Save this session
let drillParent = null;          // { liveboardId } — set while drilled into a detail board (Q4)
let authFailed = false;          // set when the embed reports AuthFailure/NoCookie; keeps the
                                 // not-logged-in overlay pinned so a late Load event can't hide it
// Columns we've pushed to the live embed via HostEvent.UpdateRuntimeFilters. That event APPENDS
// (omitting a column does NOT remove it), so to make removals stick we resend an empty-values entry
// for any previously-applied column that's no longer wanted. Reset on each (re)render (fresh iframe).
let appliedRuntimeCols = new Set();
// Personal liveboards — the connected user's identity (for scoping copy discovery) + a one-shot flag
// so a freshly-created copy opens straight into Edit mode. Captured in connect(); non-fatal if absent.
let currentUserName = '';        // display name (for copy titles)
let currentUserLogin = '';       // login id or GUID → created_by_user_identifiers when discovering copies
let justCreatedCopyId = '';      // set by personalizeFlow(); render()'s onDone triggers HostEvent.Edit once
let plbArmedDelete = '';         // copy id whose ✕ is armed for a confirm-click (inline delete)
let plbArmedTimer = null;        // disarm timer for the above
let plbDiscovering = false;      // true while refreshPersonalCopies() is in flight (shows a skeleton tab)
let plbClickTimer = null;        // debounces a copy-tab click so a dblclick can cancel it (rename vs switch)
let pendingHostConfirm = false;  // a shared-link (#s=) host is awaiting an explicit Connect click
let tokenServerAvailable = true; // Trusted Auth mints via the local token server; probed on boot (see probeTokenServer)
let bearerMintError = '';        // S58: why connect()'s discovery mint failed ('' = no failure) — copy only, never the token
const isTrustedAuth = (t) => t === 'TrustedAuthTokenCookieless' || t === 'TrustedAuthToken';
// S58: Discovery's in-memory bearer belongs to ONE host + trusted auth mode; drop it (fail closed)
// whenever either changes, so a token minted for host A is never sent to host B.
function dropBearer() { Discovery.setBearerToken(''); bearerMintError = ''; }

// ── AI Insights (headless REST panel) runtime state ───────────────────────────
let aiQuery = '';   // last free-text question typed into the AI Insights panel

// Spotter Chat (MCP) panel preferences. Deliberately module-local rather than in
// state.js: they are presentation choices for a panel that isn't an SDK embed, and
// they carry no shareable meaning (a link can't replay someone else's MCP session).
const mcpPrefs = {
  showThinking: true,     // render the is_thinking lane at all
  frameHeight: 'auto',    // 'auto' grows each answer frame to its content; else px
  hideTokens: true,       // hide the answer's search-token chips (rules_UNSTABLE)
  liveboardName: '',      // prefills the create_dashboard title
  streamChunks: true,     // token-by-token, vs holding each message until complete
  pollIntervalMs: 600,    // get_session_updates cadence
  systemContext: '',      // persona / standing instructions → send_session_message additional_context
  // Vendor relabeling, merged OVER lib/spotter-mcp/labels.json for this browser only.
  // null = use the server's file unchanged; an object overrides/extends it per request.
  labels: null,
};
let mcpHealth = null;   // last /api/spotter-mcp/health payload — the live tool list
let mcpLabelsDraft = null; // Labels editor rows incl. still-blank ones — must outlive renderInspector()
let aiLimit = 3;    // how many insights to auto-generate (each = 1 answer + 1 data call)
let aiBusy = false; // a relevant-questions / answer call is in flight
let pendingSpotterQuery = null; // NL question to run in Spotter on its next load (AI Insights bridge)
let aiInsightsCache = {};       // worksheetId -> { wsName, items:[{query, answer, error}] } — auto-insights, so revisits are instant

// ── Custom Liveboard filter state ─────────────────────────────────────────────
let cfbCols = [];            // ordered list of column names shown as filter controls
let cfbSelected = {};        // { colName: [selectedValues] }
let cfbSort = {};            // { colName: 'asc' | 'desc' | 'custom' | 'metric' } — value display order
let cfbOrder = {};           // { colName: [orderedValues] } — drag-defined order for 'custom'
let cfbMetric = {};          // { colName: { col, agg, dir } } — sort-by-another-column config for 'metric'
let cfbValueCache = {};      // { colName: [allDistinctValues] }
let cfbContents = [];        // raw liveboard data blocks (column_names + data_rows) kept for metric aggregation
let cfbNumericCols = [];     // column names whose values are numeric — offered as metric columns
let cfbDateCols = new Set();  // date-named columns whose values are epoch numbers — displayed as dates
let cfbMetricCache = {};     // memoized aggregate maps, keyed `${filterCol}|${metricCol}|${agg}`
let cfbAllColumns = [];      // all column names discovered from the liveboard
let _cfbBuilding = false;    // guard against concurrent builds
let lbTagFilter = '';        // Q3: active "filter by tag" selection for the Liveboard picker
let cfbLoadedFor = '';       // liveboardId the column/value cache currently belongs to
let _cfbLoadPromise = null;  // in-flight single liveboard/data fetch (dedupes concurrent callers)
const CFB_RECORD_SIZE = 10000; // rows pulled once to derive filter columns + distinct values

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };

// ── Boot ───────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  const seed = window.TS_CONFIG ? {
    host: window.TS_CONFIG.thoughtSpotHost || '',
    worksheetId: window.TS_CONFIG.worksheetId || '',
    liveboardId: window.TS_CONFIG.liveboardId || '',
    vizId: window.TS_CONFIG.vizId || '',
    searchTokenString: window.TS_CONFIG.searchTokenString || '',
    executeSearch: !!window.TS_CONFIG.executeSearch,
  } : {};
  loadState(seed);

  // Rebuild the in-memory custom-action registry from restored state (shared link / reload).
  // Without this, re-attached actions exist on the embed but the dispatcher can't find them,
  // so URL / write-back actions silently no-op for anyone opening a shared setup.
  getState().customActions.forEach(a => {
    customActionRegistry[a.id] = { type: a.type, label: a.label, urlTemplate: a.urlTemplate, webhook: a.webhook, drillLiveboardId: a.drillLiveboardId };
  });

  renderEmbedList();
  bindTopbar();
  bindBottomPanel();
  bindDisplayMenu();
  bindDemoMode();
  bindApiHints();
  bindStateOverlay();
  // When a trusted-auth token is minted & applied, feed it to REST discovery so object lists
  // populate for token-only users (no browser session), then re-discover against the host.
  // A token applied from the modal must NOT be a back door around the confirm overlay: connect()
  // is what clears pendingHostConfirm/holdHostPersist, so calling it here would trust an
  // unconfirmed shared-link host without a click (S10). applyConfig() is itself a no-op on the
  // host while unconfirmed; Confirm re-runs both.
  // S58: the token is handed to connect(), which seeds the bearer only AFTER its own S10 checks.
  seedAuthHooks({ logEvent, onTokenApplied: (token) => {
    if (pendingHostConfirm) { applyConfig(); showHostConfirm(getState().host); return; }
    // A blank/malformed host input stops connect() before applyConfig(), so re-init the SDK here then.
    if (token && getState().host) { connect({ silent: true, token }).then((went) => { if (went === false) { applyConfig(); render(); } }); return; }
    applyConfig(); render();
  } });
  // S58 (mid-session expiry): adopt the SDK's own successful re-mints for the connected host, so
  // discovery's bearer does not outlive the embed's. Inspector rendering still runs first.
  const inspectToken = window.__onAuthToken;
  window.__onAuthToken = (info) => {
    inspectToken?.(info);
    const st = getState();
    if (!info?.error && info?.response?.token && info.host === st.host && isTrustedAuth(st.authType) && !pendingHostConfirm) {
      Discovery.setBearerToken(info.response.token); bearerMintError = '';
    }
  };
  if (window.__TS_PLAYGROUND_PROBE) window.__bearerSet = () => Discovery.hasBearerToken(); // boolean only, never the token

  const s = getState();
  $('#host-input').value = s.host;
  $('#auth-select').value = s.authType;
  $('#auth-config-btn').hidden = s.authType === 'None';

  // A host arriving via the (attacker-controllable) #s= hash must be confirmed before we touch it.
  // Set this BEFORE the first render() so nothing — not even the embed iframe — contacts the host.
  pendingHostConfirm = !!(s.host && getHostSource() === 'hash');
  // While unconfirmed, keep the hash host out of localStorage so a dismissed shared link can't
  // auto-connect on the user's NEXT visit (the URL hash already carries it — no need to store it).
  // holdAllPersist() extends that to the REST of the payload (authType, auth.*, styles.cssUrl…).
  if (pendingHostConfirm) { holdHostPersist(true); holdAllPersist(); }

  applyConfig();
  renderInspector();
  // Skip the first render when connect() is about to run — it will render after discovering objects,
  // avoiding a double iframe creation (flicker + double network cost) on every page load.
  setActive(s.section, { skipRender: !!(s.host && !pendingHostConfirm) });

  // Clear All button for the custom filter bar
  $('#cfb-clear')?.addEventListener('click', () => {
    cfbSelected = {};
    persistCfb();
    document.querySelectorAll('.cfb-panel .cfb-value-cb').forEach(cb => { cb.checked = false; });
    document.querySelectorAll('.cfb-panel .cfb-item--all input').forEach(cb => { cb.checked = true; });
    document.querySelectorAll('.cfb-toggle').forEach(btn => { btn.textContent = 'All'; btn.classList.remove('cfb-toggle--active'); });
    // cfbSelected is now {}, so the desired set is just any Inspector runtime filters; pushRuntimeFilters
    // emits empty-values clears for the de-selected cfb columns (a bare [] would clear nothing — append).
    if (currentEmbed) { try { pushRuntimeFilters(buildParentRuntimeFilters().filter(f => f.columnName && f.values && f.values.length)); } catch (_) {} logEvent('CustomFilter', 'cleared'); }
  });

  // Export button for the custom filter bar (REST: /api/rest/2.0/report/liveboard).
  // Format comes from the adjacent #cfb-format select (PDF/XLSX/CSV/PNG).
  $('#cfb-export')?.addEventListener('click', downloadCfbReport);

  // Probe for the local token server BEFORE auto-connect. If it's absent (frontend opened via
  // Live Server / a static host with no Node backend), Trusted Auth can't mint tokens — grey out
  // the option and fall back to browser-session auth so Connect doesn't dead-end.
  await probeTokenServer();

  // Auto-connect — but NOT to a host that arrived via the (attacker-controllable) #s= hash.
  // A shared link can name any host; connecting fires credentialed REST probes at it, so a
  // hash-sourced host requires an explicit click. Hosts from localStorage (you used it here
  // before) or the operator's config.js seed are trusted and connect silently.
  if (pendingHostConfirm) {
    showHostConfirm(s.host);
  } else if (s.host) {
    connect({ silent: true });
  } else {
    setOverlay('not-connected');
  }
});

// A shared link proposed a host. Show it — along with everything else the link carries that has
// security weight — and require a click before we touch it. The Confirm button is the ONLY caller
// that may trust the host (trustHost), because it is the only one the user reaches via this
// disclosure (S10).
function showHostConfirm(host) {
  setOverlay('confirm-host');
  const label = $('#confirm-host-name');
  if (label) label.textContent = host;
  renderConfirmExtras();
  const btn = $('#confirm-host-go');
  if (btn) btn.onclick = () => connect({ trustHost: true });
}

/**
 * List the non-host parts of the shared link that decide what happens on Connect. The auth mode is
 * the important one: a trusted-auth link makes THIS browser's token server mint a real token and
 * hand it to the named host. All values are link-derived, so they go in via textContent only.
 */
function renderConfirmExtras() {
  const ul = $('#confirm-host-extras');
  if (!ul) return;
  const s = getState();
  const rows = [];
  if (s.authType && s.authType !== 'None') {
    rows.push(`Auth mode: ${s.authType} — connecting mints a sign-in token on your token server and sends it to that host.`);
  } else {
    rows.push('Auth mode: None (your existing browser session with that host).');
  }
  if (s.auth?.username) rows.push(`Mint tokens for user: ${s.auth.username}`);
  if (s.auth?.orgId) rows.push(`Org: ${s.auth.orgId}`);
  if (s.styles?.cssUrl) rows.push(`Loads a remote stylesheet: ${s.styles.cssUrl}`);
  if (s.styles?.iconSpriteUrl) rows.push(`Loads a remote icon sprite: ${s.styles.iconSpriteUrl}`);
  ul.textContent = '';
  rows.forEach(t => { const li = document.createElement('li'); li.textContent = t; ul.appendChild(li); });
  ul.hidden = false; // rows always carries at least the auth-mode line
}

// ── Unconfirmed-link persistence hold ─────────────────────────────────────────
// state.js's holdHostPersist() blanks only `host` from localStorage, so the rest of an unconfirmed
// #s= payload (authType, auth.username/orgId, styles.cssUrl…) would still be written and outlive a
// dismissed link. state.js is the guard-protected sanitize layer, so the hold is completed here:
// snapshot whatever localStorage held BEFORE the link was opened and restore it, on a short poll,
// until the user confirms.
//
// Two reasons this POLLS rather than hanging off subscribe():
//   • `setState(patch, {silent:true})` skips notify() but still calls schedulePersist(), so a
//     subscribe-driven restore would silently never fire for a silent write.
//   • schedulePersist() writes 250ms after the last change; a restore scheduled behind that left a
//     ~150ms window in which the tab could be closed with the link's payload in storage. Polling
//     cuts that to at most one interval.
// RESIDUAL RISK (unavoidable without state.js, which is guard-protected): this is a
// write-then-revert, not a suppression. A tab closed inside one poll interval of a persist still
// leaves the link's non-host payload in localStorage. The real fix is to generalise
// `_holdHostPersist` (state.js:159) to omit the whole payload rather than just `host`.
const LS_STATE_KEY = 'tsp_state_v1'; // must match STORAGE_KEY in js/state.js
const PERSIST_HOLD_POLL_MS = 50;     // upper bound on the exposure window
let preLinkStorage = null;           // the pre-link localStorage entry (null = there was none)
let persistHoldTimer = null;         // the poll handle; non-null means the hold is armed

function restorePreLinkStorage() {
  try {
    if (preLinkStorage === null) localStorage.removeItem(LS_STATE_KEY);
    else localStorage.setItem(LS_STATE_KEY, preLinkStorage);
  } catch (_) {}
}
function holdAllPersist() {
  if (persistHoldTimer) return;
  try { preLinkStorage = localStorage.getItem(LS_STATE_KEY); } catch (_) { preLinkStorage = null; }
  restorePreLinkStorage();
  persistHoldTimer = setInterval(() => {
    try { if (localStorage.getItem(LS_STATE_KEY) !== preLinkStorage) restorePreLinkStorage(); } catch (_) {}
  }, PERSIST_HOLD_POLL_MS);
}
function releaseAllPersist() {
  clearInterval(persistHoldTimer);
  persistHoldTimer = null;
  preLinkStorage = null;
}

/** Open the trusted-auth modal — never while a shared-link host is unconfirmed (it can mint). */
function openAuthModalGuarded() {
  if (pendingHostConfirm) {
    toast('Confirm the shared host first — token minting is blocked until you do.');
    showHostConfirm(getState().host);
    return;
  }
  openAuthModal();
}

// ── Trusted-auth availability ─────────────────────────────────────────────────
// Trusted Auth mints short-lived tokens via the local Node server (/api/auth/token).
// Opened WITHOUT that server (Live Server on :5500, or any static host), the endpoint
// 404s / connection-refuses — so probe /api/auth/config and, if it's not there, grey out
// the Trusted-token option (+ hide "Token claims…") instead of letting Connect fail.
const TRUSTED_UNAVAILABLE_NOTE = 'Trusted Auth needs the local token server — run `npm start` (port 3000).';

async function probeTokenServer() {
  try {
    const res = await fetch(`${API_BASE}/api/auth/config`, { headers: { Accept: 'application/json' } });
    tokenServerAvailable = res.ok && (res.headers.get('content-type') || '').includes('application/json');
  } catch (_) {
    tokenServerAvailable = false; // network error / connection refused / wrong origin
  }
  applyTrustedAuthAvailability();
  applyLocalOnlyAvailability(); // same probe gates the relay-backed sections (Spotter Chat)
}

function applyTrustedAuthAvailability() {
  const sel = $('#auth-select');
  const opt = sel?.querySelector('option[value="TrustedAuthTokenCookieless"]');
  const btn = $('#auth-config-btn');
  if (opt) {
    opt.disabled = !tokenServerAvailable;
    opt.textContent = tokenServerAvailable ? 'Auth: Trusted token' : 'Auth: Trusted token (local server only)';
  }
  if (sel) sel.title = tokenServerAvailable ? 'Authentication type' : TRUSTED_UNAVAILABLE_NOTE;

  if (!tokenServerAvailable) {
    // A shared link / stored state may have left us on a trusted mode we can't fulfil.
    // Fall back to browser-session auth so Connect doesn't dead-end on a missing endpoint.
    if (getState().authType !== 'None') {
      setState({ authType: 'None' });
      dropBearer(); // S58
      if (sel) sel.value = 'None';
      applyConfig();
      logEvent('Trusted Auth', 'Unavailable — no local token server. Using browser session.');
      toast(TRUSTED_UNAVAILABLE_NOTE, 'info');
    }
    if (btn) { btn.hidden = true; btn.disabled = true; }
  } else if (btn) {
    btn.disabled = false;
  }
}

// ── Config bridge (state → embed.js/initSDK shape) ─────────────────────────────
/**
 * Hide "Show underlying data" in exactly the menus that offer the drill-through action. hiddenActions
 * is embed-wide (no per-viz variant), so instead: ThoughtSpot renders a code-based action's menu item
 * with its id as the DOM id, in the same popover as the built-in items — hide the built-in one in any
 * popover that also holds ours. Follows the action's own scoping (pinned vizIds or column), and needs
 * no focus tracking: a :focus-within version broke the moment the user pressed on the menu, because
 * focus moves into the popover (verified live, 26.8.0.cl). rules_UNSTABLE depends on ThoughtSpot's
 * internal DOM ids — re-verify after a cluster upgrade.
 */
function drillPerVizCssRules(s) {
  const d = s.drill || {};
  if (s.section !== 'drillthrough' || !d.enabled || !d.hideUnderlyingData) return {};
  return {
    [`[data-testid="popover-container"]:has([id="${DT_ACTION_ID}"]) #context-menu-item-show-underlying-data`]: { display: 'none !important' },
  };
}
// "Host header" layout (Custom Liveboard): the host renders title + tabs. hideLiveboardHeader would also
// drop the native filter chips, and hideTabPanel makes HostEvent.SetActiveTab a silent no-op — so the
// title is hidden by flag and the native tab bar by an UNSTABLE internal-class CSS rule (re-verify per release).
const hostHeaderOn = (s) => s.section === 'liveboard-custom' && (s.cfbLayout === 'host-header' || s.cfbLayout === 'host-header-actions');
// Actions variant: also hides the native action row (UNSTABLE class) — no HostEvent exists for the star, so it is dropped.
// isLiveboardHeaderSticky:false stops the sticky header drawing a faded duplicate chip row once that row is hidden.
const hostActionsOn = (s) => hostHeaderOn(s) && s.cfbLayout === 'host-header-actions';
const HOST_ACTIONS_RULE = { '[class*="pinboard-header-module__headerContainer"]': { display: 'none !important' } };
const hostFlags = (s) => ({ showLiveboardTitle: false, hideTabPanel: false, ...(hostActionsOn(s) && { isLiveboardHeaderSticky: false }) });
// S73 Spotter-icon presets. The sprite is ThoughtSpot's documented sample (symbol id rd-icon-spotter);
// the image is a generic MIT icon (Bootstrap Icons "robot" — deliberately not a sparkle, so the swap is visible). Both on jsDelivr, verified live.
const SPOTTER_SAMPLE_SPRITE = 'https://cdn.jsdelivr.net/gh/thoughtspot/custom-css-demo/alternate-spotter-icon.svg';
// S82: our own sprites (icons/ in this repo, served by jsDelivr's GitHub proxy). One per format: pure
// vector, and a PNG / JPEG raster wrapped in <symbol id="rd-icon-spotter"><image href="data:…"/> —
// iconSpriteUrl only accepts an SVG sprite, so a raster must be embedded in one.
const SPOTTER_OWN_BASE = 'https://cdn.jsdelivr.net/gh/BibekTS/ThoughtSpot-Embed-Playground@main/icons/';
const SPOTTER_OWN_SPRITES = [
  ['Our SVG sprite', 'spotter-sprite.svg', 'Pure-vector sprite (teal chat bubble) from this repo\'s icons/ folder'],
  ['Our PNG sprite', 'spotter-sprite-png.svg', 'A PNG (purple bolt, transparent) embedded as a data: image inside the sprite'],
  ['Our JPEG sprite', 'spotter-sprite-jpeg.svg', 'A JPEG (amber bulb, solid square) embedded as a data: image inside the sprite'],
];
const SPOTTER_SAMPLE_IMAGE = 'https://cdn.jsdelivr.net/npm/bootstrap-icons@1.11.3/icons/robot.svg';
// CSS fallback for a standalone image (a sprite file does not draw as a CSS background): hide the tile
// hover button's own icon, paint the image in ::before. Liveboard tile only; selectors are unstable.
function spotterIconCssRules(imageUrl) {
  return {
    '[data-testid="ask-ai"] svg': { display: 'none !important' },
    '[data-testid="ask-ai"]::before': {
      content: '""', display: 'inline-block !important', width: '16px !important', height: '16px !important',
      'margin-right': '6px !important', background: `url(${imageUrl}) center/contain no-repeat !important`,
    },
  };
}
const HOST_HEADER_TAB_RULE = { '[class*="pinboard-tab-panel-module__tabPanel"]': { display: 'none !important' } };
function effectiveCssRules(s) {
  return { ...(s.styles.rules || {}), ...drillPerVizCssRules(s), ...(hostHeaderOn(s) ? HOST_HEADER_TAB_RULE : {}), ...(hostActionsOn(s) ? HOST_ACTIONS_RULE : {}) };
}
function hasStyles(s) {
  return Object.keys(s.styles.variables || {}).length || Object.keys(effectiveCssRules(s)).length || !!s.styles.cssUrl;
}
// Beta: customizations.content (UI-text relabels) — separate from customizations.style above.
function hasContent(s) {
  return Object.keys(s.styles.strings || {}).length || Object.keys(s.styles.stringIDs || {}).length;
}
// S74: text -> HTML-inert text, for SDK options the SDK writes with innerHTML (loginFailedMessage).
const escHtml = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function buildConfig() {
  const s = getState();
  const cfg = {
    thoughtSpotHost: s.host,
    authType: s.authType,
    worksheetId: s.worksheetId,
    liveboardId: s.liveboardId,
    vizId: s.vizId,
    answerId: s.answerId,
    searchTokenString: s.searchTokenString,
    executeSearch: s.executeSearch,
  };
  if (hasStyles(s)) {
    const style = {};
    // customCSSUrl loads FIRST; the inline customCSS below overrides it on conflict (SDK-documented order).
    if (s.styles.cssUrl) style.customCSSUrl = s.styles.cssUrl;
    const customCSS = {};
    if (Object.keys(s.styles.variables).length) customCSS.variables = s.styles.variables;
    const rules = effectiveCssRules(s);
    if (Object.keys(rules).length) customCSS.rules_UNSTABLE = rules;
    if (Object.keys(customCSS).length) style.customCSS = customCSS;
    cfg._customStyles = style;
  }
  if (hasContent(s)) {
    // customizations.content — UI-only text relabels. Does NOT reach server-rendered exports (CSV/XLSX/PDF).
    const content = {};
    if (Object.keys(s.styles.strings).length) content.strings = s.styles.strings;
    if (Object.keys(s.styles.stringIDs).length) content.stringIDs = s.styles.stringIDs;
    cfg._customContent = content;
  }
  // exposeTranslationIDs is a per-embed ViewConfig flag (not customizations.content) — carried on the
  // config and applied per embed in doRender. On: every label renders as <string[stringID]> for ID discovery.
  if (s.styles.exposeIds) cfg._exposeTranslationIDs = true;
  // customizations.iconSpriteUrl — a SIBLING of customizations.style (not inside it). init-level; the SDK
  // falls back to it per field, so a per-embed customizations object without one does not drop it.
  if (s.styles.iconSpriteUrl) cfg._iconSpriteUrl = s.styles.iconSpriteUrl;
  // S74: error-message controls (init-level suppress/loginFailed; per-embed showAlerts:false).
  if (s.errorOpts?.suppressErrorAlerts) cfg._suppressErrorAlerts = true;
  // The SDK writes loginFailedMessage with containerEl.innerHTML (1.49 processAuthFailure), so a
  // shared-link value would be live HTML — escape it here, the single path to init().
  if (s.errorOpts?.loginFailedMessage) cfg._loginFailedMessage = escHtml(s.errorOpts.loginFailedMessage);
  if (s.errorOpts?.showAlerts === false) cfg._hideAlerts = true;
  // Opt IN to EmbedEvent.VizPointClick. Subscribing it suppresses ThoughtSpot's own left-click
  // behaviour inside the iframe, so only the drill-through demo (with drill on) asks for it.
  if (s.section === 'drillthrough' && s.drill?.enabled) cfg._vizPointClick = true;
  if (s.authType !== 'None') cfg.trustedAuth = buildTrustedAuthConfig(s.auth);
  window.TS_CONFIG = cfg; // keep a single consistent config object around
  return cfg;
}
function applyConfig() {
  const cfg = buildConfig(); // always refresh window.TS_CONFIG — the code generator reads it
  // S10: initSDK() must never see an unconfirmed (#s=-supplied) host. SDK init() authenticates
  // IMMEDIATELY — under trusted auth it calls getAuthToken (minting a REAL token on this user's
  // own token server) and ships it to thoughtSpotHost, with no embed render and no click. Every
  // applyConfig() call site funnels through here, so the short-circuit covers all of them; Connect
  // clears pendingHostConfirm and re-runs applyConfig(), so nothing is lost.
  if (pendingHostConfirm) return cfg;
  initSDK(cfg);
  return cfg;
}

// ── Connection ────────────────────────────────────────────────────────────────
async function connect({ silent = false, trustHost = false, token = '' } = {}) {
  let host = $('#host-input').value.trim().replace(/\/+$/, '');
  if (!host) { toast('Enter a host URL first.'); return false; } // false = never proceeded (onTokenApplied falls back)
  // Auto-prefix https:// when the user omits the scheme (e.g. "my-co.thoughtspot.cloud").
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) { host = 'https://' + host; }
  // Normalize to the bare ORIGIN, in lockstep with state.js's sanitize(): that guard accepts only
  // an origin, so writing anything richer here (a pasted '…/#/home') would connect fine now and
  // then silently vanish on the next load when sanitize blanks it. The writer and the sanitizer
  // must agree — same rule the org recorded for safeNavUrl.
  try { host = new URL(host).origin; } catch { toast('That does not look like a valid host URL.'); return false; }
  if (!isHttpUrl(host)) { toast('Host must be an http(s) URL.'); return false; }
  $('#host-input').value = host;
  // S10: only the confirm overlay's own button may trust a shared-link host. Any other route here
  // — notably the token-applied auto-connect — must leave the overlay standing. Typing a DIFFERENT
  // host and connecting is the user authoring their own host, so that is trusted as before.
  if (pendingHostConfirm && !trustHost && host === getState().host) {
    showHostConfirm(getState().host);
    return;
  }
  pendingHostConfirm = false; // an explicit Connect trusts this host for the session
  holdHostPersist(false);     // lift the localStorage suppression now that host is confirmed
  releaseAllPersist();        // …and the whole-payload hold that rode along with it
  setState({ host });
  const seq = ++connectSeq;                       // this attempt's ticket
  const isStale = () => seq !== connectSeq || getState().host !== host;
  dropBearer(); // S58: fail closed — a host change, Retry or failed mint never reuses the old bearer
  setStatus('connecting', 'Connecting…');
  // Show a prominent connecting state on the main stage immediately — discovery below can take a
  // few seconds, and until now the stage kept showing the "not connected" walkthrough (only the
  // top-bar pill changed), which read as broken. Phase 0 = verifying the session.
  setConnectPhase(0);
  setOverlay('connecting');
  const cfg = applyConfig();
  // S58: under trusted auth, discovery needs a bearer — there may be no browser session at all.
  // Only reached past the S10 confirm above, so an unconfirmed host never sees a minted token.
  // A failed mint is non-fatal: discovery falls back to the cookie, and the 401 overlay says why.
  if (isTrustedAuth(getState().authType) && tokenServerAvailable) {
    if (token) Discovery.setBearerToken(token);
    else {
      try {
        const t = await mintTrustedToken(cfg);
        if (isStale()) return;
        // The user may have picked None mid-mint (its dropBearer() can't cancel this await) — then
        // don't re-arm the bearer; discovery just carries on on the browser session.
        if (isTrustedAuth(getState().authType)) Discovery.setBearerToken(t);
      } catch (e) {
        if (isStale()) return;
        if (isTrustedAuth(getState().authType)) {
          bearerMintError = String(e?.message || e).slice(0, 300);
          logEvent('Auth', `✗ Token mint for discovery failed: ${bearerMintError}`);
        }
      }
    }
  }

  const org = await Discovery.discoverOrg(host);
  if (isStale()) return; // a newer connect() owns the UI now — drop this response entirely
  if (!org.ok) {
    connected = false;
    const isCors = org.reason === 'cors';
    // 'proxy' = the host answered 200 with something that is not ThoughtSpot JSON (an SSO or
    // corporate-proxy login page). Reporting that as "Unreachable" sent people debugging DNS.
    const isProxy = org.reason === 'proxy';
    const label = org.status === 401 ? 'Not logged in' : isCors ? 'CORS blocked' : isProxy ? 'Not ThoughtSpot' : 'Unreachable';
    const detail = org.status === 401 && bearerMintError ? `Token mint failed: ${bearerMintError}` : isCors
      ? `Host is reachable, but the browser blocked the cross-origin REST call. Add ${location.origin} to ThoughtSpot’s CORS allowlist (Develop → Customizations → Security Settings). The embed iframe is unaffected.`
      : org.error;
    setStatus('error', label, detail);
    if (!silent) toast(isCors
      ? `CORS blocked — add ${location.origin} to ThoughtSpot’s CORS allowlist. The embed still renders via the iframe.`
      : `Could not verify session: ${org.error}`, 'error');
    if (isCors) {
      // CORS: REST is blocked but the embed iframe still works — show the error overlay with
      // "Proceed anyway" so the user can still render without fixing CORS first.
      const titleEl = $('#error-title');
      if (titleEl) titleEl.textContent = 'Could not render';
      const proceedBtn = $('#state-overlay .st-error [data-act="proceed"]');
      if (proceedBtn) proceedBtn.hidden = false;
      $('#error-sub').textContent = `CORS blocked — add ${location.origin} to ThoughtSpot’s CORS allowlist (Develop → Customizations → Security Settings). Click "Proceed anyway" to render the embed via the iframe.`;
      setOverlay('error');
    } else {
      setOverlay(org.status === 401 ? 'not-logged-in' : 'not-connected');
    }
    renderInspector();
    return;
  }
  connected = true;
  bearerMintError = ''; // the cookie fallback worked — a later SDK auth failure must not blame the mint
  setStatus('ok', `${org.userName}${org.orgName ? ' · ' + org.orgName : ''}`);
  currentUserName = org.userName || '';

  currentUserLogin = ''; // re-resolved (scoped to this session's identity) by refreshPersonalCopies()
  setConnectPhase(1); // session verified — now loading the object catalog (the slow metadata searches)
  const objs = await Discovery.discoverObjects(host);
  if (isStale()) return; // ditto — never let a stale catalog overwrite the newer host's objects
  if (objs.ok) discovered = { worksheets: objs.worksheets, liveboards: objs.liveboards };
  // Standalone saved Answers are cached in a flat session global (not keyed by host), so clear it
  // on (re)connect — otherwise a host switch keeps showing the prior host's answers and the picker's
  // "load once" guard never refetches for the new host. Fresh undefined re-triggers loadAnswers().
  answerList = undefined;
  answersLoading = false;
  // Customize Columns' tile + user caches are session caches too (the user GUID is per host/session).
  ccTiles.clear(); ccTmls.clear(); ccLbs.clear(); ccUsers.clear(); ccUserErrs.clear(); pcCopies.clear(); ccSeq++; ccInflight.clear(); pcInflight.clear();
  // Personal liveboards: repopulate the current board's copies (non-fatal — refreshPersonalCopies
  // resolves the scoping identity itself and stays empty if that or the search fails).
  if (getState().personalLb?.enabled) refreshPersonalCopies();
  renderInspector();
  render();
}

function setStatus(state, text, detail) {
  const e = $('#conn-status');
  e.dataset.state = state;
  // Text goes in the .tb-status-txt span so it can ellipsize; the dot is a ::before.
  const txt = e.querySelector('.tb-status-txt') || e;
  txt.textContent = text;
  // Always expose the full value on hover — the pill may truncate a long "user · org".
  e.title = detail || text;
}

// ── Embed rail ──────────────────────────────────────────────────────────────
function renderEmbedList() {
  const ul = $('#embed-list');
  ul.innerHTML = '';
  RAIL_GROUPS.forEach(g => {
    const lbl = el('li', 'rail-group');
    lbl.textContent = g.label;
    ul.appendChild(lbl);
    g.ids.forEach(id => {
      const e = META[id];
      const li = el('li', 'embed-item');
      if (e.parent) li.classList.add('embed-item--sub'); // drawn indented under its parent section
      li.dataset.id = e.id;
      li.innerHTML = `<span class="ei-name">${e.name}</span><span class="ei-cls">${e.cls}</span>`;
      const blurb = EMBED_BLURBS[e.id];
      if (blurb) {
        li.setAttribute('aria-label', `${e.name} — ${blurb}`);
        attachRailTip(li, e.name, e.cls, blurb);
      }
      li.addEventListener('click', () => {
        // Sections that need the Node relay are greyed out when it isn't there.
        if (li.classList.contains('unavailable')) { toast(LOCAL_ONLY_NOTE, 'info'); return; }
        setActive(e.id);
      });
      ul.appendChild(li);
    });
  });
  applyLocalOnlyAvailability();
}

// ── Local-server-only sections ────────────────────────────────────────────────
// Spotter Chat (MCP) is not a pure browser embed: every turn goes through the Node
// relay (/api/spotter-mcp/*), which forwards the caller's own bearer to the MCP proxy.
// Served from a static host (Vercel, Live Server) those routes don't exist, so Ask
// dead-ends on an unexplained HTTP 404. Grey the rail item out on exactly the signal
// that already gates Trusted Auth — tokenServerAvailable, the /api/auth/config probe.
const LOCAL_ONLY_SECTIONS = new Set(['spotter-chat']);
const LOCAL_ONLY_NOTE = 'Spotter Chat (MCP) needs the local Node relay — run `npm start` (port 3000).';
// Where a greyed-out section sends you instead: the nearest equivalent that works in a
// plain browser. Keep this in sync with LOCAL_ONLY_SECTIONS.
const LOCAL_ONLY_FALLBACK = { 'spotter-chat': 'spotter' };

function applyLocalOnlyAvailability() {
  document.querySelectorAll('.embed-item').forEach(li => {
    const id = li.dataset.id;
    if (!LOCAL_ONLY_SECTIONS.has(id)) return;
    const off = !tokenServerAvailable;
    li.classList.toggle('unavailable', off);
    li.setAttribute('aria-disabled', String(off));
    const cls = li.querySelector('.ei-cls');
    if (cls) cls.textContent = off ? 'local server only' : META[id].cls;
    // attachRailTip reads this at hover time, so the reason replaces the blurb live.
    if (off) li.dataset.tipNote = LOCAL_ONLY_NOTE;
    else delete li.dataset.tipNote;
  });

  // A shared link or restored state may have left us ON a section we can't run.
  const cur = getState().section;
  if (!tokenServerAvailable && LOCAL_ONLY_SECTIONS.has(cur)) {
    logEvent('MCP', 'Spotter Chat unavailable — no local relay. Switched to Spotter AI.');
    toast(LOCAL_ONLY_NOTE, 'info');
    setActive(LOCAL_ONLY_FALLBACK[cur] || 'search');
  }
}

// Instant, styled hover tooltip for the rail. A body-anchored element is used
// (not a CSS ::after) because #rail has overflow-y:auto, which would clip any
// tooltip extending past its right edge.
let railTipEl = null;
function attachRailTip(item, name, cls, blurb) {
  const show = () => {
    if (!railTipEl) {
      railTipEl = el('div', 'rail-tip');
      document.body.appendChild(railTipEl);
    }
    railTipEl.innerHTML =
      `<div class="rail-tip-title">${name} <span class="rail-tip-cls">${cls}</span></div>` +
      // dataset.tipNote lets a section replace its blurb at hover time — used to say
      // WHY a greyed-out item is greyed out instead of describing what it would do.
      `<div class="rail-tip-body">${item.dataset.tipNote || blurb}</div>`;
    const r = item.getBoundingClientRect();
    railTipEl.style.left = `${r.right + 10}px`;
    railTipEl.style.top = `${r.top + r.height / 2}px`;
    railTipEl.dataset.show = 'true';
  };
  const hide = () => { if (railTipEl) railTipEl.dataset.show = 'false'; };
  item.addEventListener('mouseenter', show);
  item.addEventListener('mouseleave', hide);
  item.addEventListener('mousedown', hide); // dismiss on click so it doesn't linger after switching
}

function setActive(id, { skipRender = false } = {}) {
  setState({ section: id });
  document.querySelectorAll('.embed-item').forEach(li => li.classList.toggle('active', li.dataset.id === id));
  const m = META[id];
  $('#insp-title').textContent = m.name;
  $('#insp-badge').textContent = m.cls;
  // Show/hide the website-native filter bar
  const cfb = $('#custom-filter-bar');
  if (cfb) cfb.hidden = id !== 'liveboard-custom';
  hostHeaderSync();
  renderPersonalStrip(); // show/hide the Personal-liveboards strip for this section
  renderInspector();
  if (!skipRender) render();
}

// ── Host header (Custom Liveboard layout): host-rendered title + tabs above the filter bar ──────────
function hostHeaderSync() {
  const hh = $('#cfb-host-header');
  if (hh) hh.hidden = !hostHeaderOn(getState());
  const ac = $('#cfb-hh-actions');
  if (ac) ac.hidden = !hostActionsOn(getState());
}
// Host action buttons → HostEvents (static labels). No Delete (destructive). Wired once.
const HH_MENU = [['Edit', 'Edit'], ['Make a copy', 'MakeACopy'], ['Download PDF', 'DownloadAsPdf'], ['Present', 'Present'],
  ['Schedule', 'Schedule'], ['Manage schedules', 'SchedulesList'], ['Liveboard info', 'LiveboardInfo'], ['Export TML', 'ExportTML']];
let _hhWired = false;
async function hhTrigger(name, label) {
  try { await currentEmbed.trigger(HostEvent[name]); logEvent('HostEvent', `${name}: ${label}`); }
  catch (e) { logEvent('HostEvent', `✗ ${name}: ${e.message}`); }
}
function hostHeaderWire() {
  if (_hhWired) return; _hhWired = true;
  const more = $('#cfb-hh-more'), menu = $('#cfb-hh-menu');
  const close = () => { menu.hidden = true; more.setAttribute('aria-expanded', 'false'); };
  $('#cfb-hh-ai').addEventListener('click', () => hhTrigger('AIHighlights', 'AI Highlights'));
  $('#cfb-hh-share').addEventListener('click', () => hhTrigger('Share', 'Share'));
  HH_MENU.forEach(([label, name]) => {
    const b = el('button'); b.type = 'button'; b.setAttribute('role', 'menuitem'); b.textContent = label; b.dataset.hostEvent = name;
    b.addEventListener('click', () => { close(); hhTrigger(name, label); });
    menu.appendChild(b);
  });
  more.addEventListener('click', e => {
    e.stopPropagation();
    menu.hidden = !menu.hidden; more.setAttribute('aria-expanded', String(!menu.hidden));
    if (!menu.hidden) menu.querySelector('button').focus();
  });
  document.addEventListener('click', e => { if (!menu.contains(e.target)) close(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !menu.hidden) { close(); more.focus(); } });
}
let _hhSeq = 0; // latest build wins — two builds on the same embed (connect → re-render) must not both append
async function hostHeaderBuild() {
  hostHeaderSync();
  const seq = ++_hhSeq;
  const s = getState();
  if (!hostHeaderOn(s)) return;
  hostHeaderWire();
  const embed = currentEmbed;
  const id = effectiveLiveboardId(s);
  // textContent only — the name comes from ThoughtSpot.
  $('#cfb-hh-title').textContent = (discovered.liveboards || []).find(l => l.id === id || l.id === s.liveboardId)?.name || 'Liveboard';
  const bar = $('#cfb-hh-tabs');
  bar.replaceChildren(); bar.hidden = true;
  let res;
  try { res = await embed.trigger(HostEvent.GetTabs); logEvent('HostEvent', 'GetTabs'); }
  catch (e) { logEvent('HostEvent', `✗ GetTabs: ${e.message}`); return; }
  if (embed !== currentEmbed || seq !== _hhSeq) return; // superseded while awaiting
  bar.replaceChildren();
  const byId = new Map((res?.Tabs || []).map(t => [t.id, t]));
  const tabs = (res?.orderedTabIds || [...byId.keys()]).map(i => byId.get(i)).filter(Boolean);
  if (tabs.length < 2) return;
  tabs.forEach((t, i) => {
    const b = el('button', 'cfb-hh-tab' + (i ? '' : ' active')); b.type = 'button'; b.setAttribute('role', 'tab');
    b.textContent = t.name || `Tab ${i + 1}`;
    b.addEventListener('click', async () => {
      try {
        await embed.trigger(HostEvent.SetActiveTab, { tabId: t.id });
        logEvent('HostEvent', `SetActiveTab: ${b.textContent}`);
        bar.querySelectorAll('.cfb-hh-tab').forEach(x => x.classList.toggle('active', x === b));
      } catch (e) { logEvent('HostEvent', `✗ SetActiveTab: ${e.message}`); }
    });
    bar.appendChild(b);
  });
  bar.hidden = false;
}

// ── Render ─────────────────────────────────────────────────────────────────
function needsMissing(s) {
  const m = META[s.section];
  if (m.needs === 'worksheet' && !s.worksheetId) return 'Pick a Worksheet / Model in the Object section.';
  if (m.needs === 'liveboard' && !s.liveboardId) return 'Pick a Liveboard in the Object section.';
  if (m.needs === 'viz' && !(s.answerId || (s.liveboardId && s.vizId)))
    return 'Pick a Liveboard + Visualization (or a standalone Answer) in the Object section.';
  return null;
}

function render() {
  // Never render (the iframe would contact the host) while a shared-link host is unconfirmed.
  if (pendingHostConfirm) { showHostConfirm(getState().host); return; }
  // A normal render always exits any active drill-down (Q4) — drop the back bar and state.
  if (drillParent) { drillParent = null; hideDrillBar(); }
  dtClosePanel(); // the detail rows belong to a specific clicked point — never survive a re-render
  document.getElementById('cc-modal')?.remove(); // the column picker belongs to the table being replaced
  const s = getState();
  document.getElementById('sq-cards')?.remove(); // question cards belong to the embed being replaced
  renderPersonalStrip(); // paint/refresh the Personal-liveboards tab strip on every render path
  // fullHeight makes the SDK grow the iframe to the Liveboard's content height; the stage must then
  // scroll and stop pinning the iframe to 100% (see the .full-height rules in styles.css). Drive
  // that purely from the active section's flag so the CSS and the embed config never disagree.
  $('#embed-area').classList.toggle('full-height', !!(s.flags[s.section] || {}).fullHeight);
  if (!s.host) { setOverlay('not-connected'); return; }

  const missing = needsMissing(s);
  if (missing) {
    $('#needs-title').textContent = `${META[s.section].name} needs a data object`;
    $('#needs-sub').textContent = missing;
    setOverlay('needs');
    refreshCode();
    return;
  }

  // Headless AI Insights (REST) — a custom DOM panel, not an SDK iframe embed.
  if (s.section === 'ai-insights') {
    if (currentEmbed) { try { currentEmbed.destroy(); } catch (_) {} currentEmbed = null; }
    destroySpotterMcp();
    setOverlay('hidden');
    flowReset(s.section);
    refreshCode();
    renderAiInsights(s);
    return;
  }

  // Spotter MCP chat — also a custom DOM panel: the server relays to the MCP proxy over SSE.
  if (s.section === 'spotter-chat') {
    if (currentEmbed) { try { currentEmbed.destroy(); } catch (_) {} currentEmbed = null; }
    document.getElementById('ai-insights-panel')?.remove();
    setOverlay('hidden');
    flowReset(s.section);
    refreshCode();
    mountSpotterMcp(s);
    // init() ran on Connect and the panel just started the frame renderer — unless it reported
    // the renderer unavailable, the SDK step is done and the flow waits for a question.
    if (flowFailed < 0) { flowReached = 0; flowActive = -1; renderFlow(); }
    return;
  }

  // Read-only + Edit Columns needs the Liveboard's table tiles first (Liveboard TML), then the picked tile
  // (+ the model's column kinds); Personal copy needs the user's copy. Until then: the read's
  // error, a "connect first" note, or a loading state while it runs.
  const cc = s.section === 'custom-columns';
  const pc = s.section === 'personal-copy';
  const ccLb = cc ? ccLbs.get(ccLbKey(s)) : null;
  const ccV = cc ? ccPick(s) : null;
  const ccTile = ccV ? ccTiles.get(ccTileKey(s, ccV.vizId)) : null;
  const ccRead = cc ? (ccV ? ccTile : ccLb) : null;
  const pcCopy = pc ? pcCopies.get(pcKey(s)) : null;
  const holdClean = () => {
    if (currentEmbed) { try { currentEmbed.destroy(); } catch (_) {} currentEmbed = null; }
    document.getElementById('ai-insights-panel')?.remove();
    destroySpotterMcp();
    flowReset(s.section);
    refreshCode();
  };
  const holdGate = (needsTitle, needsSub, loadingSub, readState, load) => {
    holdClean();
    if (readState?.none) { // no copy yet: FIND ran, CREATE waits for a click
      const lbName = discovered.liveboards.find(lb => lb.id === s.liveboardId)?.name || ccLbs.get(`${s.host}|${s.liveboardId}`)?.name || 'this Liveboard';
      $('#pc-create-title').textContent = `You don’t have a personal copy of “${lbName}” yet`; // TS-derived name: textContent
      $('#pc-create-sub').textContent = connected ? `Clicking below makes a copy of “${lbName}” that only you edit.` : 'Connect above first.';
      pcBusyUi();
      setOverlay('pc-create');
      return;
    }
    if (readState) {
      showRenderError(readState.error);
      // Re-rendering can't fix a read that failed ("Reload" in the inspector re-reads it).
      const proceedBtn = $('#state-overlay .st-error [data-act="proceed"]');
      if (proceedBtn) proceedBtn.hidden = true;
      return;
    }
    if (!connected) {
      $('#needs-title').textContent = needsTitle;
      $('#needs-sub').textContent = needsSub;
      setOverlay('needs');
      return;
    }
    $('#loading-sub').textContent = loadingSub;
    setOverlay('loading');
    load();
  };
  if (cc && ccLb?.ok && !ccV) { // read fine, but nothing to show
    holdClean();
    $('#needs-title').textContent = 'This Liveboard has no table tiles';
    $('#needs-sub').textContent = 'The Table view shows one table tile. Pick a Liveboard with a table-mode tile above.';
    setOverlay('needs');
    return;
  }
  if (cc && !ccRead?.ok) {
    holdGate('Edit Columns needs a connection', 'Connect above: the table tiles and their columns are read from the Liveboard over REST.',
      ccV ? 'Reading the tile’s columns from the Liveboard…' : 'Reading the Liveboard’s table tiles…',
      ccRead, () => (ccV ? ccLoadTile(s.host, s.liveboardId, ccV.vizId) : ccLoadLiveboard(s.host, s.liveboardId)));
    return;
  }
  if (pc && !pcCopy?.id) {
    holdGate('Personal copy needs a connection', 'Connect above: your copy is found (or created) over REST as the signed-in user.',
      'Finding your personal copy…', pcCopy, () => pcEnsure());
    return;
  }

  applyConfig();
  if (currentEmbed) { try { currentEmbed.destroy(); } catch (_) {} currentEmbed = null; }
  // Drop any leftover custom panel when switching back to a real embed.
  document.getElementById('ai-insights-panel')?.remove();
  destroySpotterMcp();

  $('#loading-sub').textContent = `${META[s.section].cls} → ${s.host}`;
  setOverlay('loading');
  refreshCode();
  flowReset(s.section);

  const fallback = setTimeout(() => { setOverlay('hidden'); logEvent('Info', 'Embed handed off — verify you are logged in at the host.'); }, 4000);

  // Personal liveboards: when a copy tab is active, render THAT board (keep state.liveboardId = the
  // Standard/source board so it stays tab #1 and copy discovery stays keyed to the source). Same
  // clone-the-config pattern enterDrill() uses.
  const cfg = buildConfig();
  cfg.liveboardId = pc ? pcCopy.id : cc ? s.liveboardId : effectiveLiveboardId(s);
  if (cc) {
    const tokens = tileTokenString(ccTile.split, ccTile.measures, readColPrefs(ccPrefKey(s, ccV.vizId)));
    cfg._colsTile = { modelId: ccTile.modelId, tokens, actionId: COLS_ACTION_ID, titleRules: CC_TITLE_RULES };
    if (window.__TS_PLAYGROUND_PROBE) window.__lastColsTokens = tokens;
  } else if (pc) cfg._visibleActions = [Action.Edit, Action.Save];         // the allowlist: only Edit and Save
  const lock = cc || pc; // these sections expose none of the action / parameter knobs in their inspectors

  authFailed = false; // fresh render — clear any prior auth-failure latch
  appliedRuntimeCols = new Set(); // fresh iframe carries no runtime filters yet
  displayByChoice = displayByActive(s) && s.displayBy.mode === 'vizs' ? (s.displayBy.options[0]?.value || '') : ''; // fresh iframe = initial view
  currentEmbed = doRender(s.section, cfg, {
    onDone() { if (authFailed) return; clearTimeout(fallback); setOverlay('hidden'); if (!lock) applyLiveFilters(); if (getState().section === 'liveboard-custom') { cfbBuild(); hostHeaderBuild(); } maybeOpenCreatedCopyForEdit(); },
    onError(msg) {
      clearTimeout(fallback);
      const str = typeof msg === 'string' ? msg : JSON.stringify(msg);
      // Auth failures (bad/expired token, blocked cookies) → the styled not-logged-in overlay,
      // latched so a trailing Load event for TS's own "Not logged in" page can't clear it.
      if (str === '__NO_COOKIE__' || str === '__AUTH_FAILURE__') { authFailed = true; setOverlay('not-logged-in'); return; }
      showRenderError(str);
    },
    onSoftError(msg) { toast(`ThoughtSpot reported an error (the embed is still usable): ${msg}`); },
    onEvent: logEvent,
  }, {
    hiddenActions: lock ? [] : hiddenActionKeys(s).map(k => Action[k]).filter(Boolean),
    disabledActions: lock ? [] : s.disabledActions.map(k => Action[k]).filter(Boolean),
    disabledActionReason: lock ? '' : s.disabledActionReason,
    customActions: buildEmbedCustomActions(s),
    runtimeParameters: lock ? [] : s.runtimeParameters,
    // visibleVizs goes AFTER the shared-link flags so it wins: vizs-mode "Display by" starts on the
    // first option's table (plus the always-visible charts).
    flags: { ...(s.flags[s.section] || {}), ...(hostHeaderOn(s) ? hostFlags(s) : {}), ...displayByInitialConfig(s) },
    spotterQuery: (s.section === 'spotter' || s.section === 'spotter-audience') ? pendingSpotterQuery : null,
    starterQuestions: sqPillQuestions(s),
  });
  sqCardsShow(s); // host-drawn question cards over the Spotter AI landing (when on)
  audienceBarSync(); // shows the host "Create audience" bar only on the Audience builder
  pendingSpotterQuery = null; // consumed — only auto-runs on the render triggered by the bridge
  flowStart(); // SDK is now creating the iframe & opening the postMessage bridge
}

// "Display by" is live only on the plain Liveboard sections (the same set as the Date button).
function displayByActive(s) {
  return ['liveboard', 'liveboard-custom', 'ai-highlights'].includes(s.section) && !!s.displayBy?.enabled;
}
// Init-time view config for vizs mode: only the first option's table (+ keepVisible charts) shows.
function displayByInitialConfig(s) {
  const d = s.displayBy;
  if (!displayByActive(s) || d.mode !== 'vizs' || !d.options.length) return {};
  return { visibleVizs: [...new Set([...d.keepVisible, d.options[0].value])] };
}

// Send the FULL desired runtime-filter set to the embed, plus an empty-values "clear" for any column
// we previously applied that's no longer in `desired` — because UpdateRuntimeFilters appends, that's
// the only way a removed filter actually leaves the board. `desired` = [{ columnName, operator, values }].
function pushRuntimeFilters(desired, logLabel = 'UpdateRuntimeFilters') {
  if (!currentEmbed) return;
  const cols = new Set(desired.map(f => f.columnName).filter(Boolean));
  const clears = [...appliedRuntimeCols].filter(c => !cols.has(c))
    .map(c => ({ columnName: c, operator: RuntimeFilterOp.EQ, values: [] }));
  try {
    currentEmbed.trigger(HostEvent.UpdateRuntimeFilters, [...desired, ...clears]);
    appliedRuntimeCols = cols;
    logEvent('HostEvent', `${logLabel}: ${desired.length} filter(s)${clears.length ? `, ${clears.length} cleared` : ''}`);
  } catch (e) {
    logEvent('HostEvent', `✗ UpdateRuntimeFilters: ${e.message}`);
    throw e;
  }
}

function applyLiveFilters() {
  const s = getState();
  if (!currentEmbed || !s.activeFilters.length) return;
  const filters = s.activeFilters.map(f => ({
    columnName: f.columnName, operator: RuntimeFilterOp[f.opKey], values: dateAwareValues(f),
  }));
  try { pushRuntimeFilters(filters); } catch (_) {}
}

// ── Connect-phase feedback ────────────────────────────────────────────────────
// connect() runs two sequential REST round-trips (verify session, then load worksheets/liveboards —
// the second is a pair of record_size:10000 metadata searches, slow on a real instance). Without
// this the main stage stays on the "not connected" walkthrough the whole time and looks frozen, so
// paint a live checklist that hands off to the SDK loading checklist once render() takes over.
const CONNECT_PHASES = ['Verifying your session', 'Loading worksheets & liveboards'];
function setConnectPhase(active) {
  const sub = $('#connecting-sub');
  if (sub) sub.textContent = `${CONNECT_PHASES[active] || CONNECT_PHASES[0]}…`;
  const root = document.getElementById('connecting-steps');
  if (!root) return;
  root.innerHTML = '';
  CONNECT_PHASES.forEach((label, i) => {
    const done = i < active, isActive = i === active;
    const row = el('div', 'lp-step' + (done ? ' lp-done' : '') + (isActive ? ' lp-active' : ''));
    row.appendChild(el('span', 'lp-mark', done ? '✓' : isActive ? '' : '○'));
    row.appendChild(el('span', 'lp-label', isActive ? `${label}…` : label));
    root.appendChild(row);
  });
}

// ── State overlay ─────────────────────────────────────────────────────────────
function setOverlay(state) {
  const wrap = $('#state-overlay');
  if (state === 'hidden') { wrap.style.display = 'none'; return; }
  wrap.style.display = 'flex';
  wrap.querySelectorAll('.st').forEach(e => e.classList.remove('active'));
  const e = wrap.querySelector(`.st-${state}`);
  if (e) e.classList.add('active');
  if (state === 'not-connected') {
    // The default copy assumes browser-session auth; trusted auth DOES need a key setup.
    const sub = wrap.querySelector('.st-not-connected .st-sub');
    if (sub) sub.textContent = getState().authType !== 'None'
      ? 'Trusted-token auth mints sign-in tokens via the local Node server — a one-time secret-key setup. Open “Token claims…” in the top bar for the step-by-step guide.'
      : 'Browser-session auth uses your existing ThoughtSpot login — no keys needed.';
  }
  if (state === 'not-logged-in') {
    $('#login-link').href = getState().host || '#';
    const authType = getState().authType;
    const isTrusted = authType === 'TrustedAuthTokenCookieless' || authType === 'TrustedAuthToken';
    const title = $('#not-logged-in-title');
    const sub = $('#not-logged-in-sub');
    if (isTrusted && bearerMintError) {
      // S58: the token server failed, so ThoughtSpot never saw a token — don't blame ThoughtSpot.
      if (title) title.textContent = 'Couldn’t get a sign-in token';
      if (sub) sub.textContent = `The token server could not mint a token (${bearerMintError}), so discovery fell back to your browser session, which ThoughtSpot did not accept. Check that the token server is running and Token claims… are right, then Retry.`;
    } else {
      if (title) title.textContent = isTrusted ? 'Embed session not authenticated' : 'Log in to ThoughtSpot first';
      if (sub) sub.textContent = isTrusted
        ? 'ThoughtSpot rejected the trusted-auth token, so the embed has no session. Re-mint a fresh token from Token claims… (Mint & apply), then it reloads automatically.'
        : 'Browser-session auth needs an active login at the host. Open ThoughtSpot, sign in, then retry.';
    }
    // Swap the actions to match the auth mode: trusted auth is fixed by re-minting (Token
    // claims…), not by signing in at the host — so promote that button and demote Retry to a
    // secondary. Browser session keeps "Open ThoughtSpot ↗" + a primary Retry.
    const loginLink = $('#login-link');
    const claimsBtn = $('#open-claims-btn');
    const retryBtn = $('#state-overlay .st-not-logged-in [data-act="retry"]');
    if (loginLink) loginLink.hidden = isTrusted;
    if (claimsBtn) claimsBtn.hidden = !isTrusted;
    if (retryBtn) retryBtn.classList.toggle('st-btn-ghost', isTrusted);
  }
}

// Route every SDK render failure through here so the "Could not render" overlay can adapt its copy
// and actions to *why* it failed. The one case worth special-casing: a cross-org access error.
// After the user switches orgs in the ThoughtSpot cluster, a shared link (or a stale picker) can
// still point at a Liveboard/Answer that only exists on the previous org. ThoughtSpot then returns
// "User has to switch orgs to request or access <TYPE> with id <id>". Dumping that raw string is
// unhelpful and "Proceed anyway" can't fix it — the object genuinely isn't reachable on this org.
// So swap in the two concrete ways out: switch back to the org that owns it, or pick a different
// object that lives on the current org.
function showRenderError(str) {
  const titleEl = $('#error-title');
  const subEl = $('#error-sub');
  const proceedBtn = $('#state-overlay .st-error [data-act="proceed"]');
  const crossOrg = /switch org/i.test(str);
  if (crossOrg) {
    // Name the object type from the SDK message (PINBOARD_ANSWER_BOOK = Liveboard, QUESTION_ANSWER_BOOK
    // = saved Answer) so the guidance matches what the user was trying to render.
    const noun = /QUESTION_ANSWER_BOOK/i.test(str) ? 'saved Answer'
      : /PINBOARD/i.test(str) ? 'Liveboard'
      : 'object';
    if (titleEl) titleEl.textContent = `This ${noun} lives on a different org`;
    subEl.textContent = `Your session switched orgs. This ${noun} exists on a different org than the `
      + `one you're connected to now, so it can't be rendered here. Either switch back to the org in `
      + `ThoughtSpot where it was created and click Retry, or pick a different ${noun} that exists on `
      + `this org from the Data panel on the right.`;
    if (proceedBtn) proceedBtn.hidden = true; // "Proceed anyway" can't reach a cross-org object
  } else {
    if (titleEl) titleEl.textContent = 'Could not render';
    subEl.textContent = str;
    if (proceedBtn) proceedBtn.hidden = false;
  }
  setOverlay('error');
}

function bindStateOverlay() {
  $('#state-overlay').addEventListener('click', (ev) => {
    const act = ev.target.dataset.act;
    if (act === 'retry') connect();
    if (act === 'proceed') render();
    if (act === 'open-claims') openAuthModalGuarded();
    if (act === 'pc-create') pcCreate();
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    // Close the raw-payload viewer first (it can sit on top of everything else)
    const pm = document.getElementById('payload-modal');
    if (pm && !pm.hidden) { pm.hidden = true; return; }
    // Then the per-recipient email composer
    const emc = document.getElementById('email-modal');
    if (emc && !emc.hidden) { emc.hidden = true; return; }
    // Close auth modal
    const modal = document.getElementById('auth-modal');
    if (modal && !modal.hidden) { modal.hidden = true; return; }
    // Close any open customSelect panel
    const openPanel = document.querySelector('.sel-panel:not([hidden])');
    if (openPanel) { openPanel.hidden = true; return; }
    // Close any open cfb panel or picker
    document.querySelectorAll('.cfb-panel:not([hidden]), .cfb-picker:not([hidden])').forEach(p => { p.hidden = true; });
  });
}

// ── Top bar ─────────────────────────────────────────────────────────────────
function bindTopbar() {
  $('#connect-btn').addEventListener('click', () => connect());
  $('#host-input').addEventListener('keydown', e => { if (e.key === 'Enter') connect(); });
  $('#share-btn').addEventListener('click', () => {
    navigator.clipboard.writeText(location.href)
      .then(() => toast('Link copied — paste it to share this exact setup.', 'success'))
      .catch(() => toast('Could not copy — try selecting the URL bar manually.'));
  });
  $('#auth-select').addEventListener('change', e => {
    setState({ authType: e.target.value });
    if (e.target.value === 'None') dropBearer(); // S58: a browser-session pick must not keep sending a token
    $('#auth-config-btn').hidden = e.target.value === 'None';
    // Modal first — it carries the setup guide, and must appear even if the SDK
    // re-init below throws (e.g. a malformed host typed into the top bar).
    if (e.target.value !== 'None') openAuthModalGuarded();
    applyConfig();
    render();
  });
  $('#auth-config-btn').addEventListener('click', openAuthModalGuarded);
  // Reset wipes every applied option — arm on first click, act on the second,
  // so a stray click next to "Best practices" can't silently destroy a setup.
  const resetBtn = $('#reset-btn');
  let resetDisarm = 0;
  const disarmReset = () => { resetBtn.classList.remove('confirm'); resetBtn.textContent = 'Reset'; };
  resetBtn.addEventListener('click', () => {
    if (!resetBtn.classList.contains('confirm')) {
      resetBtn.classList.add('confirm');
      resetBtn.textContent = 'Reset all options?';
      clearTimeout(resetDisarm);
      resetDisarm = setTimeout(disarmReset, 2600);
      return;
    }
    clearTimeout(resetDisarm);
    disarmReset();
    resetState({ keepConnection: true });
    // Keep all cfb module state in sync with the cleared store.
    cfbCols = []; cfbSelected = {}; cfbSort = {}; cfbOrder = {}; cfbMetric = {};
    cfbValueCache = {}; cfbContents = []; cfbNumericCols = []; cfbDateCols = new Set();
    cfbMetricCache = {}; cfbAllColumns = []; cfbLoadedFor = '';
    aiInsightsCache = {}; aiQuery = '';   // force AI Insights to regenerate after a reset
    document.querySelectorAll('.act-hide, .act-disable').forEach(cb => { cb.checked = false; });
    renderInspector();
    applyConfig();
    render();
    toast('Options reset', 'success');
  });
}

// ── Display menu ──────────────────────────────────────────────────────────────
// The Webhooks tab is an experimental (beta) panel, hidden by default. This "Display ▾"
// popover lets you reveal it; the choice is remembered per-browser (localStorage only —
// it's a UI preference, not part of the shareable state).
const WH_TAB_PREF_KEY = 'ts-playground.showWebhookTab';

function webhookTabVisible() {
  try { return localStorage.getItem(WH_TAB_PREF_KEY) === '1'; } catch (_) { return false; }
}

/** Show/hide the Webhooks tab. When hiding a tab that's currently active, fall back to Event Log. */
function applyWebhookTabVisibility(show, { persist = false } = {}) {
  const tab = $('#wh-tab');
  if (!tab) return;
  tab.hidden = !show;
  const box = $('#toggle-wh-tab');
  if (box) box.checked = show;
  if (persist) { try { localStorage.setItem(WH_TAB_PREF_KEY, show ? '1' : '0'); } catch (_) {} }
  if (!show && bottomTab === 'webhook') $('.bp-tab[data-tab="log"]').click();
}

function bindDisplayMenu() {
  applyWebhookTabVisibility(webhookTabVisible());   // reflect the saved preference on boot

  const btn = $('#display-btn');
  const pop = $('#display-pop');
  if (!btn || !pop) return;
  const setOpen = (open) => {
    pop.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
  };
  btn.addEventListener('click', (e) => { e.stopPropagation(); setOpen(pop.hidden); });
  // Click-outside / Escape close the popover.
  document.addEventListener('click', (e) => { if (!pop.hidden && !e.target.closest('.tb-menu')) setOpen(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !pop.hidden) setOpen(false); });

  const box = $('#toggle-wh-tab');
  if (box) box.addEventListener('change', () => applyWebhookTabVisibility(box.checked, { persist: true }));
}

// ── Demo mode ─────────────────────────────────────────────────────────────────
// Presenter view: hides the top bar, the options inspector and the bottom panel so an
// audience sees only the embed (plus the embed-type rail). Per-browser UI preference
// (localStorage only — like the Webhooks tab, it is not part of the shareable state).
const DEMO_PREF_KEY = 'ts-playground.demoMode';

function applyDemoMode(on, { persist = false } = {}) {
  document.body.classList.toggle('demo-mode', on);
  $('#demo-exit').hidden = !on;
  $('#demo-api').hidden = !on;
  if (persist) { try { localStorage.setItem(DEMO_PREF_KEY, on ? '1' : '0'); } catch (_) {} }
}

function bindDemoMode() {
  let saved = false;
  try { saved = localStorage.getItem(DEMO_PREF_KEY) === '1'; } catch (_) {}
  applyDemoMode(saved);
  $('#demo-btn').addEventListener('click', () => applyDemoMode(true, { persist: true }));
  $('#demo-exit').addEventListener('click', () => applyDemoMode(false, { persist: true }));
  // Shift+D toggles — ignored while typing (keys inside the embed iframe never reach us).
  document.addEventListener('keydown', (e) => {
    if (!e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || e.key.toLowerCase() !== 'd') return;
    if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    e.preventDefault();
    applyDemoMode(!document.body.classList.contains('demo-mode'), { persist: true });
  });
}

// ── API hints ─────────────────────────────────────────────────────────────────
// A toggle (like Demo mode): when on, hovering a host-rendered control pops the ThoughtSpot API(s)
// behind it. Controls rendered INSIDE the embed iframe (e.g. the SDK's own custom-action buttons)
// are cross-origin and can't be hovered from here — their configured counterparts (the chips in the
// Custom actions inspector) are covered instead. Per-browser UI preference, not shared state.
const API_HINT_PREF_KEY = 'ts-playground.apiHints';
const hhEvent = (name, desc) => [{ method: 'SDK', scope: 'visual-embed-sdk', path: `embed.trigger(HostEvent.${name})`, desc }];
const REPORT_API = { method: 'POST', scope: 'TS REST', path: '/api/rest/2.0/report/liveboard', desc: 'Export the liveboard (PDF/XLSX/CSV/PNG); active filters bake in as override_filters.' };
const RUNTIME_FILTERS_API = { method: 'SDK', scope: 'visual-embed-sdk', path: 'embed.trigger(HostEvent.UpdateRuntimeFilters, …)', desc: 'Apply runtime filters live — no re-render. Appends, so clearing resends the column with values:[].' };
const CUSTOM_ACTION_API = { method: 'SDK', scope: 'visual-embed-sdk', path: 'embed.on(EmbedEvent.CustomAction)', desc: 'Fires when the action is clicked inside the embed; the payload carries the clicked row/viz.' };
// Audience builder: every call behind the flow, shared by the API hints and the APIs Used tab. The
// /prism/?op=… rows are INTERNAL GraphQL the SDK's AnswerService sends (captured live); call them only
// through the documented AnswerService methods their Docs links point at.
const TS_DOCS = 'https://developers.thoughtspot.com/docs/';
const AUD_API = {
  register: { method: 'SDK', scope: 'visual-embed-sdk', path: "customActions: [{ id: 'create-audience', position: PRIMARY, target: ANSWER }]", desc: 'Registers the Create audience button; ThoughtSpot draws it on every Spotter answer.', docs: TS_DOCS + 'code-based-custom-action#_code_based_custom_action_for_spotter' },
  customAction: { method: 'SDK', scope: 'visual-embed-sdk', path: 'embed.on(EmbedEvent.CustomAction)', desc: 'The button on the answer was clicked. payload.answerService is bound to that answer’s session.', docs: TS_DOCS + 'Enumeration_EmbedEvent#_customaction' },
  queryTriggered: { method: 'SDK', scope: 'visual-embed-sdk', path: 'embed.on(EmbedEvent.SpotterQueryTriggered)', desc: 'A question was sent ({ prompt, convId, worksheetId }). The host button waits for the answer.', docs: TS_DOCS + 'Enumeration_EmbedEvent#_spotterquerytriggered' },
  data: { method: 'SDK', scope: 'visual-embed-sdk', path: 'embed.on(EmbedEvent.Data)', desc: 'The answer finished. Its data.vizId is kept for the host button.', docs: TS_DOCS + 'Enumeration_EmbedEvent#_data' },
  spotterData: { method: 'SDK', scope: 'visual-embed-sdk', path: 'embed.on(EmbedEvent.SpotterData)', desc: 'Spotter replied with text only, so there is no answer to build an audience from.', docs: TS_DOCS + 'Enumeration_EmbedEvent#_spotterdata' },
  getAnswerService: { method: 'SDK', scope: 'visual-embed-sdk', path: 'embed.getAnswerService(vizId) → HostEvent.GetAnswerSession', desc: 'Host button: gets the session of the latest answer. Without the vizId, Spotter returns the conversation’s first answer.', docs: TS_DOCS + 'Class_SpotterEmbed#_getanswerservice' },
  getTML: { method: 'POST', scope: 'TS GraphQL', path: '/prism/?op=GetUnsavedAnswerTML', desc: 'svc.getTML(): the answer TML. answer.search_query is the search tokens; tables[0].name is the model.', docs: TS_DOCS + 'Class_AnswerService#_gettml' },
  getSQL: { method: 'POST', scope: 'TS GraphQL', path: '/prism/?op=GetSQLQuery', desc: 'svc.getSQLQuery(): the SQL ThoughtSpot generated for this answer. No Save needed.', docs: TS_DOCS + 'Class_AnswerService#_getsqlquery' },
  fetchData: { method: 'POST', scope: 'TS GraphQL', path: '/prism/?op=GetTableWithHeadlineData', desc: 'svc.fetchData(offset, 1000), paged up to 50,000 rows: the rows behind the ID list.', docs: TS_DOCS + 'Class_AnswerService#_fetchdata' },
  searchdata: { method: 'POST', scope: 'server→TS', path: '/api/rest/2.0/searchdata', desc: 'Re-run tokens now: runs the stored tokens on the model with the user’s token, so RLS applies. Public REST API.', docs: TS_DOCS + 'restV2-playground?apiResourceId=http%2Fapi-endpoints%2Fdata%2Fsearch-data' },
  csv: { method: 'BROWSER', scope: 'no API', path: 'Blob → audience.csv', desc: 'Download CSV is built in the browser from the ID list. No request is made.' },
};
const AUD_BLOCK_APIS = { dynamic: ['getTML', 'searchdata'], sql: ['getSQL'], static: ['fetchData', 'csv'] };

// [selector, (element) => catalog items]. First match wins (most specific selectors first).
const API_HINT_RULES = [
  ['#aud-create', () => [AUD_API.getAnswerService, AUD_API.getTML, AUD_API.getSQL, AUD_API.fetchData]],
  ['.aud-rerun', () => [AUD_API.searchdata]],
  ['[data-aud="csv"]', () => [AUD_API.csv]],
  ['[data-aud]', (e) => (AUD_BLOCK_APIS[e.dataset.aud] || []).map(k => AUD_API[k])],
  ['#aud-bar', () => [AUD_API.register, AUD_API.customAction, AUD_API.queryTriggered, AUD_API.data]],
  ['#cfb-hh-title', () => [{ method: 'POST', scope: 'TS REST', path: '/api/rest/2.0/metadata/search', desc: 'The Liveboard name comes from metadata discovery (the same call that fills the pickers).' }]],
  ['#cfb-hh-ai', () => hhEvent('AIHighlights', 'Opens the AI Highlights insights panel inside the Liveboard.')],
  ['#cfb-hh-share', () => hhEvent('Share', 'Opens ThoughtSpot’s share dialog for the Liveboard.')],
  ['#cfb-hh-more', () => [{ method: 'SDK', scope: 'visual-embed-sdk', path: 'embed.trigger(HostEvent.*)', desc: 'Each menu item fires one HostEvent (Edit, MakeACopy, DownloadAsPdf, Present, Schedule, …).' }]],
  ['#cfb-hh-menu button', (e) => hhEvent(e.dataset.hostEvent, `Menu action “${e.textContent}”.`)],
  ['.cfb-hh-tab', () => [
    { method: 'SDK', scope: 'visual-embed-sdk', path: 'embed.trigger(HostEvent.SetActiveTab, { tabId })', desc: 'Switches the Liveboard tab inside the iframe.' },
    { method: 'SDK', scope: 'visual-embed-sdk', path: 'embed.trigger(HostEvent.GetTabs)', desc: 'Read once after render to build this tab bar.' }]],
  ['#cfb-clear', () => [RUNTIME_FILTERS_API]],
  ['#cfb-export, #cfb-format', () => [REPORT_API]],
  ['.cfb-col', () => [
    { method: 'POST', scope: 'TS REST', path: '/api/rest/2.0/metadata/liveboard/data', desc: 'Derives the filter’s values from the Liveboard’s data.' },
    { method: 'POST', scope: 'playground', path: '/api/filter-values', desc: 'CORS-safe relay for filter values, using YOUR minted token.' }, RUNTIME_FILTERS_API]],
  ['.plb-add', () => [
    { method: 'POST', scope: 'TS REST', path: '/api/rest/2.0/metadata/copyobject', desc: 'Makes your own editable copy of the Liveboard.' },
    { method: 'POST', scope: 'TS REST', path: '/api/rest/2.0/tags/assign', desc: 'Tags the copy so it can be found again.' }]],
  ['.plb-tab-close', () => [{ method: 'POST', scope: 'TS REST', path: '/api/rest/2.0/metadata/delete', desc: 'Deletes this personal copy from ThoughtSpot.' }]],
  ['.plb-tab', () => [{ method: 'POST', scope: 'TS REST', path: '/api/rest/2.0/metadata/search', desc: 'Personal copies are listed by owner + tag; switching re-renders the embed on the chosen Liveboard.' }]],
  ['.chip', (e) => {
    const a = getState().customActions.find(x => e.textContent.startsWith(`${x.label} · `));
    const items = [{ method: 'SDK', scope: 'visual-embed-sdk', path: 'customActions: [{ id, name, position, target }]', desc: 'Registers the button in the embed config; ThoughtSpot renders it inside the iframe.' }, CUSTOM_ACTION_API];
    if (a?.type === 'writeback') items.push({ method: 'POST', scope: 'playground', path: '/api/writeback', desc: 'Write-back sink (stub; requires TS_ALLOW_DEV_PROXY on the server).' });
    if (a?.type === 'drill') items.push({ method: 'SDK', scope: 'visual-embed-sdk', path: 'new LiveboardEmbed(…, { runtimeFilters })', desc: 'Re-renders the detail Liveboard with the parent + clicked-point filters.' });
    return items;
  }],
  ['#connect-btn', () => [{ method: 'GET', scope: 'TS REST', path: '/api/rest/2.0/auth/session/user', desc: 'Verify the session and read user + current org.' }]],
  ['#auth-select, #auth-config-btn', () => [
    { method: 'POST', scope: 'playground', path: '/api/auth/token', desc: 'Trusted auth: mint a short-lived token (the server injects secret_key).' },
    { method: 'POST', scope: 'server→TS', path: '/api/rest/2.0/auth/token/full', desc: 'ThoughtSpot token mint — server-side only.' }]],
];

function bindApiHints() {
  const btns = [$('#api-hint-btn'), $('#demo-api')];
  const pop = $('#api-hint-pop');
  let on = false;
  try { on = localStorage.getItem(API_HINT_PREF_KEY) === '1'; } catch (_) {}
  let current = null;
  const hide = () => { pop.hidden = true; current = null; };
  const show = (target, items) => {
    pop.innerHTML = '';
    pop.appendChild(el('div', 'api-group-t', 'ThoughtSpot API used'));
    items.forEach(it => pop.appendChild(apiRow(it)));
    pop.hidden = false;
    const r = target.getBoundingClientRect();
    const w = pop.offsetWidth, h = pop.offsetHeight;
    const left = Math.max(12, Math.min(r.left, window.innerWidth - w - 12));
    const top = r.bottom + 6 + h > window.innerHeight ? Math.max(12, r.top - 6 - h) : r.bottom + 6;
    pop.style.left = left + 'px'; pop.style.top = top + 'px';
  };
  const apply = () => btns.forEach(b => { b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
  apply();
  btns.forEach(b => b.addEventListener('click', () => {
    on = !on; apply(); hide();
    try { localStorage.setItem(API_HINT_PREF_KEY, on ? '1' : '0'); } catch (_) {}
  }));
  document.addEventListener('mouseover', (e) => {
    if (!on || !(e.target instanceof Element) || pop.contains(e.target)) return;
    for (const [sel, fn] of API_HINT_RULES) {
      const t = e.target.closest(sel);
      if (!t) continue;
      if (t === current) return;
      const items = fn(t).filter(it => it.path && !/undefined/.test(it.path));
      if (!items.length) break;
      current = t; show(t, items); return;
    }
    hide();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hide(); });
  document.addEventListener('scroll', hide, true);
}

// ── Bottom panel ────────────────────────────────────────────────────────────
function bindBottomPanel() {
  document.querySelectorAll('.bp-tab').forEach(t => t.addEventListener('click', () => {
    bottomTab = t.dataset.tab;
    document.querySelectorAll('.bp-tab').forEach(x => x.classList.toggle('active', x === t));
    $('#pane-log').classList.toggle('active', bottomTab === 'log');
    $('#pane-code').classList.toggle('active', bottomTab === 'code');
    $('#pane-flow').classList.toggle('active', bottomTab === 'flow');
    $('#pane-apis').classList.toggle('active', bottomTab === 'apis');
    $('#pane-webhook').classList.toggle('active', bottomTab === 'webhook');
    $('#copy-code').hidden = bottomTab !== 'code';
    $('#code-smaller').hidden = $('#code-bigger').hidden = bottomTab !== 'code';
    if ($('#bottom').dataset.open === 'false') toggleBottom(true);
    if (bottomTab === 'code') refreshCode();
    if (bottomTab === 'flow') renderFlow();
    if (bottomTab === 'apis') renderApis();
    if (bottomTab === 'webhook') startWebhookPolling(); else stopWebhookPolling();
  }));
  $('#bp-toggle').addEventListener('click', () => toggleBottom());
  $('#clear-log').addEventListener('click', () => {
    if (bottomTab === 'webhook') { clearWebhookInbox(); return; }
    $('#log-list').innerHTML = '<div class="log-empty">No events yet — interact with the embed.</div>';
    logCount = 0; $('#log-count').textContent = '0';
  });
  const composeBtn = $('#wh-compose-toggle');
  if (composeBtn) composeBtn.addEventListener('click', toggleComposer);
  const apisBtn = $('#wh-apis-toggle');
  if (apisBtn) apisBtn.addEventListener('click', toggleWebhookApis);
  // Raw-payload modal: close on scrim click or the ✕ (Escape is handled globally above).
  const pm = $('#payload-modal');
  if (pm) pm.querySelectorAll('[data-close="payload"]').forEach(b => b.addEventListener('click', () => { pm.hidden = true; }));
  // Per-recipient email composer: close on scrim click or the ✕ (Escape handled globally above).
  const em = $('#email-modal');
  if (em) em.querySelectorAll('[data-close="email"]').forEach(b => b.addEventListener('click', () => { em.hidden = true; }));
  $('#copy-code').addEventListener('click', () => {
    navigator.clipboard.writeText(generateCode()).then(() => toast('SDK code copied', 'success'));
  });
  let codeFs = applyCodeFontSize(readPref('pg.codeFontSize', 12));
  $('#code-smaller').addEventListener('click', () => { codeFs = applyCodeFontSize(codeFs - 1); });
  $('#code-bigger').addEventListener('click', () => { codeFs = applyCodeFontSize(codeFs + 1); });
  setBottomExpanded(false);
  $('#bp-expand').addEventListener('click', () => {
    const on = $('#bottom').dataset.expanded !== 'true';
    setBottomExpanded(on);
    if (on && $('#bottom').dataset.open === 'false') toggleBottom(true); // full screen opens a closed panel
  });
  document.addEventListener('keydown', (e) => {
    // Leave Esc to an open modal first; only exit full screen when nothing else claims it.
    if (e.key !== 'Escape' || $('#bottom').dataset.expanded !== 'true') return;
    if (document.querySelector('.modal:not([hidden]), [role="dialog"]:not([hidden])')) return;
    setBottomExpanded(false);
  });
}
function toggleBottom(force) {
  const bp = $('#bottom');
  const open = force != null ? force : bp.dataset.open === 'false';
  bp.dataset.open = String(open);
  $('#bp-toggle').classList.toggle('open', open);
  $('#bp-toggle').setAttribute('aria-expanded', String(open)); // keep the a11y state with the visual one
}

function logEvent(type, data) {
  flowMark(type);
  logCount++;
  $('#log-count').textContent = String(logCount);
  const list = $('#log-list');
  const empty = list.querySelector('.log-empty');
  if (empty) empty.remove();
  const row = el('div', 'log-row');
  // Use textContent — data comes from embed events/TS payloads (untrusted); type is a const string.
  const timeEl = el('span', 'lr-time'); timeEl.textContent = new Date().toTimeString().slice(0, 8);
  const typeEl = el('span', 'lr-type'); typeEl.textContent = type;
  const dataEl = el('span', 'lr-data'); dataEl.textContent = String(data);
  row.append(timeEl, typeEl, dataEl);
  list.insertBefore(row, list.firstChild);
}

// ═══ WEBHOOK INBOX — live view of ThoughtSpot deliveries hitting server.js /api/webhook ═══════════
// The receiver is opt-in (TS_ALLOW_WEBHOOK_SINK) and localhost-only; this panel just polls it and
// renders what lands. Every payload-derived string enters the DOM via textContent (untrusted → XSS).
let webhookTimer = null;

function startWebhookPolling() {
  if (webhookTimer) return;
  fetchWebhookEvents();                         // paint immediately
  webhookTimer = setInterval(fetchWebhookEvents, 4000);
}
function stopWebhookPolling() {
  if (webhookTimer) { clearInterval(webhookTimer); webhookTimer = null; }
}

async function fetchWebhookEvents() {
  try {
    const res = await fetch(`${API_BASE}/api/webhook/events`, { headers: { Accept: 'application/json' } });
    if (!res.ok) return;
    renderWebhookEvents(await res.json());
  } catch (_) { /* server unreachable — keep the last render */ }
}

async function clearWebhookInbox() {
  try { await fetch(`${API_BASE}/api/webhook/events`, { method: 'DELETE' }); } catch (_) {}
  $('#wh-count').textContent = '0';
  fetchWebhookEvents();                          // repaint from the (now empty) live state
}

function receiverOffHint() {
  const hint = el('div', 'wh-hint');
  const h = el('div', 'wh-hint-title'); h.textContent = 'Receiver is off';
  const b = el('div', 'wh-hint-sub'); b.textContent = 'Arm it, register a webhook, then trigger a schedule:';
  const ol = el('ol', 'wh-hint-steps');
  [
    'TS_ALLOW_WEBHOOK_SINK=true TS_WEBHOOK_SECRET=<secret> npm start',
    'ngrok http 3000',
    'npm run register-webhook -- --url=https://<ngrok>/api/webhook',
    'npm run schedule-liveboard -- --liveboard="Webhooks Testing" --users=… --emails=…',
    'In ThoughtSpot: open the schedule → Send now',
  ].forEach((s) => { const li = el('li'); li.textContent = s; ol.appendChild(li); });
  const foot = el('div', 'wh-hint-foot'); foot.textContent = 'Full walkthrough: docs/webhook-inbox-demo.md';
  hint.append(h, b, ol, foot);
  return hint;
}

function waitingHint(secretConfigured) {
  const e = el('div', 'wh-empty');
  const t = el('div', 'wh-empty-title'); t.textContent = 'Waiting for a delivery…';
  const s = el('div', 'wh-empty-sub');
  s.textContent = secretConfigured
    ? 'Receiver armed, signatures verified. Trigger a schedule (Send now), or use ＋ Compose delivery.'
    : 'Receiver armed (no shared secret — deliveries show unverified). Trigger a schedule, or use ＋ Compose delivery.';
  e.append(t, s);
  return e;
}

function renderWebhookEvents(data) {
  const list = $('#wh-list');
  const events = Array.isArray(data.events) ? data.events : [];
  $('#wh-count').textContent = String(events.length);

  if (!data.enabled) { list.replaceChildren(receiverOffHint()); return; }
  if (!events.length) { list.replaceChildren(waitingHint(data.secretConfigured)); return; }

  const frag = document.createDocumentFragment();
  const summary = batchingSummary(events);
  if (summary) frag.appendChild(summary);
  events.forEach((ev) => frag.appendChild(webhookCard(ev)));
  list.replaceChildren(frag);
}

function isLiveboardSchedule(ev) {
  const p = ev?.payload || {};
  return p.eventType === 'LIVEBOARD_SCHEDULE'
      || p.data?.notificationType === 'LIVEBOARD_SCHEDULE'
      || Array.isArray(p.data?.recipients);       // defensive — recipients array ⇒ a schedule delivery
}

// Serialize a delivery to the exact text the payload viewer shows (JSON + an attachments note).
function payloadText(ev) {
  let text;
  try { text = JSON.stringify(ev.payload, null, 2); } catch (_) { text = String(ev.payload); }
  if (ev.files?.length) text += `\n\n// attachments: ${ev.files.map((f) => `${f.filename} (${f.size} bytes)`).join(', ')}`;
  return text;
}

// An ⓘ button that pops the raw payload into a modal — so the live 4s re-render of the inbox can't
// collapse it out from under you (an inline toggle got wiped on every poll). Returns { btn }.
function payloadViewer(ev) {
  const btn = el('button', 'wh-ibtn'); btn.textContent = 'ⓘ';
  btn.title = 'View raw payload'; btn.setAttribute('aria-label', 'View raw payload');
  btn.addEventListener('click', () => openPayloadModal(ev));
  return { btn };
}

// Show one delivery's raw payload in the centered modal. All payload-derived text goes in via
// textContent (untrusted → never innerHTML).
function openPayloadModal(ev) {
  const modal = $('#payload-modal');
  if (!modal) return;
  const text = payloadText(ev);
  const pre = $('#wh-payload-pre'); if (pre) pre.textContent = text;
  const sub = $('#wh-payload-sub');
  if (sub) {
    const kind = ev.notificationType || ev.payload?.eventType || 'webhook event';
    const bits = [kind, timeStr(ev.receivedAt), ev.verified ? '✓ verified' : '⚠ unverified'].filter(Boolean);
    sub.textContent = bits.join('  ·  ');
  }
  const copy = $('#wh-payload-copy');
  if (copy) copy.onclick = () => navigator.clipboard.writeText(text)
    .then(() => toast('Payload copied', 'success'))
    .catch(() => toast('Could not copy'));
  modal.hidden = false;
}

function timeStr(iso) { try { return new Date(iso).toTimeString().slice(0, 8); } catch (_) { return ''; } }

// ── Per-recipient email composer (PREVIEW ONLY) ──────────────────────────────────────────────────
// Turns one scheduled-Liveboard delivery into a customized email per recipient — resolving {{tokens}}
// against each recipient — with that delivery's rendered report shown as the attachment. It does NOT
// send: no mail transport is wired (that would touch server.js). It renders exactly what WOULD go out.
// Every payload-derived value enters the DOM via textContent (untrusted webhook data → never innerHTML).
const EMAIL_TPL_DEFAULT = {
  subject: 'Your {{liveboard}} report',
  body: 'Hi {{recipient}},\n\n'
      + 'Attached is your {{liveboard}} report ({{format}}), generated on {{date}}.\n'
      + 'This copy was rendered with your own access.\n\n'
      + 'Thanks,\nThe Analytics Team',
};

// Replace {{token}} with vars[token]; leave unknown tokens untouched so typos are visible in preview.
function fillTemplate(tpl, vars) {
  return String(tpl).replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k) ? vars[k] : m));
}

function emailComposerBtn(ev) {
  const btn = el('button', 'wh-ibtn wh-ibtn--email');
  btn.textContent = '✉';
  btn.title = 'Compose a customized email per recipient (report attached)';
  btn.setAttribute('aria-label', 'Compose per-recipient email');
  btn.addEventListener('click', () => openEmailComposer(ev));
  return btn;
}

function openEmailComposer(ev) {
  const modal = $('#email-modal');
  if (!modal) return;
  const p = ev.payload || {};
  const data = p.data || {};
  const sched = data.scheduleDetails || {};
  const recipients = Array.isArray(data.recipients) ? data.recipients : [];
  const file = (Array.isArray(ev.files) ? ev.files : [])[0] || null;
  const ctx = {
    liveboard: p.metadataObject?.name || 'Scheduled Liveboard',
    format: String(sched.fileFormat || '').toUpperCase() || 'PDF',
    date: (() => { try { return new Date(ev.receivedAt).toISOString().slice(0, 10); } catch (_) { return ''; } })(),
    file,
    recipients,
  };

  const sub = $('#wh-email-sub');
  if (sub) sub.textContent = `${ctx.liveboard} · ${recipients.length} recipient${recipients.length === 1 ? '' : 's'}${file ? ` · ${file.filename}` : ' · no attachment'}`;

  const subjEl = $('#wh-email-subject');
  const bodyEl = $('#wh-email-body');
  if (subjEl && !subjEl.value) subjEl.value = EMAIL_TPL_DEFAULT.subject;
  if (bodyEl && !bodyEl.value) bodyEl.value = EMAIL_TPL_DEFAULT.body;

  const rerender = () => renderEmailPreviews(ctx, subjEl ? subjEl.value : '', bodyEl ? bodyEl.value : '');
  if (subjEl) subjEl.oninput = rerender;
  if (bodyEl) bodyEl.oninput = rerender;
  rerender();

  modal.hidden = false;
}

function renderEmailPreviews(ctx, subjectTpl, bodyTpl) {
  const wrap = $('#wh-email-previews');
  const count = $('#wh-email-count');
  if (!wrap) return;
  const recips = ctx.recipients.length ? ctx.recipients : [{ name: '(no recipients on this delivery)', email: '' }];
  if (count) count.textContent = `${recips.length} email${recips.length === 1 ? '' : 's'} — one customized per recipient`;
  const frag = document.createDocumentFragment();
  recips.forEach((r) => {
    const vars = {
      recipient: r?.name || r?.email || 'there',
      email: r?.email || r?.name || '',
      liveboard: ctx.liveboard,
      format: ctx.format,
      date: ctx.date,
    };
    frag.appendChild(emailPreviewCard(r, fillTemplate(subjectTpl, vars), fillTemplate(bodyTpl, vars), ctx.file));
  });
  wrap.replaceChildren(frag);
}

function emailPreviewCard(r, subject, body, file) {
  const card = el('div', 'wh-email-card');
  const ext = r?.type === 'EXTERNAL_EMAIL';

  const to = el('div', 'wh-email-row');
  const toK = el('span', 'wh-email-k'); toK.textContent = 'To';
  const toV = el('span', 'wh-email-v'); toV.textContent = r?.email || r?.name || '—';
  const tag = el('span', `wh-email-tag ${ext ? 'wh-email-tag--ext' : 'wh-email-tag--user'}`);
  tag.textContent = ext ? 'EXT' : 'USER';
  to.append(toK, toV, tag);

  const subjRow = el('div', 'wh-email-row');
  const sK = el('span', 'wh-email-k'); sK.textContent = 'Subject';
  const sV = el('span', 'wh-email-v wh-email-subjline'); sV.textContent = subject;
  subjRow.append(sK, sV);

  const pre = el('pre', 'wh-email-preview-body');
  pre.textContent = body;   // resolved template — textContent, never innerHTML

  card.append(to, subjRow, pre);

  if (file) {
    const att = el('div', 'wh-email-attach');
    const a = document.createElement('a');
    a.className = 'wh-file'; a.href = `${API_BASE}${file.href}`; a.target = '_blank'; a.rel = 'noopener';
    a.textContent = `📎 ${file.filename} · ${fmtBytes(file.size)}`;
    att.appendChild(a);
    card.appendChild(att);
  }
  return card;
}

// One delivery → a card. Scheduled-Liveboard deliveries get the batching card; KPI alerts and
// anything else keep the classic head + body.
function webhookCard(ev) {
  const kpi = ev.payload?.data?.scheduledMetricUpdateWebhookNotification;
  if (!kpi && isLiveboardSchedule(ev)) return liveboardScheduleCard(ev);

  const card = el('div', 'wh-card');
  const head = el('div', 'wh-card-head');
  const badge = el('span', `wh-badge ${ev.verified ? 'wh-badge--ok' : 'wh-badge--warn'}`);
  badge.textContent = ev.verified ? '✓ verified' : '⚠ unverified';
  badge.title = ev.verifyReason || '';
  const type = el('span', 'wh-type'); type.textContent = ev.notificationType || 'webhook event';
  const time = el('span', 'wh-time'); time.textContent = timeStr(ev.receivedAt);
  const pv = payloadViewer(ev);
  head.append(badge, type, time, pv.btn);
  card.appendChild(head);
  card.appendChild(kpi ? kpiAlertBody(ev.payload.data, kpi) : genericBody(ev.payload));
  return card;
}

function kpiAlertBody(data, kpi) {
  const wrap = el('div', 'wh-kpi');
  const rule = kpi.monitorRuleForWebhook || {};
  const exec = kpi.ruleExecutionDetails || {};

  const title = el('div', 'wh-kpi-title');
  title.textContent = rule.ruleName || rule.metricName || 'KPI alert';
  wrap.appendChild(title);

  const grid = el('div', 'wh-kpi-grid');
  const field = (label, value) => {
    if (value == null || value === '') return;
    const f = el('div', 'wh-kpi-field');
    const l = el('span', 'wh-kpi-label'); l.textContent = label;
    const v = el('span', 'wh-kpi-value'); v.textContent = String(value);
    f.append(l, v); grid.appendChild(f);
  };
  field('Metric', rule.metricName);
  field('Change', exec.percentageChange);
  field('New value', exec.currentMetricValue);
  field('When', exec.executionTimestamp);
  field('Schedule', rule.scheduleString);
  field('Recipient', data.currentUser?.displayName || data.currentUser?.email);
  wrap.appendChild(grid);

  // Only surface http(s) links from the payload — guards against a javascript: URL in the href.
  const links = [
    ['View metric', rule.metricUrl],
    ['Modify alert', kpi.modifyUrl],
    ['Unsubscribe', kpi.unsubscribeUrl],
  ].filter(([, href]) => typeof href === 'string' && /^https?:\/\//i.test(href));
  if (links.length) {
    const bar = el('div', 'wh-kpi-actions');
    links.forEach(([label, href]) => {
      const a = document.createElement('a');
      a.className = 'wh-link'; a.href = href; a.target = '_blank'; a.rel = 'noopener';
      a.textContent = label;
      bar.appendChild(a);
    });
    wrap.appendChild(bar);
  }
  return wrap;
}

function fmtBytes(n) {
  if (n == null || Number.isNaN(n)) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// A scheduled-Liveboard delivery → one clean card: type pill + who · a one-line "why" · recipient
// chips · the downloadable report · an ⓘ to reveal the raw payload.
function liveboardScheduleCard(ev) {
  const p = ev.payload || {};
  const data = p.data || {};
  const sched = data.scheduleDetails || {};
  const recipients = Array.isArray(data.recipients) ? data.recipients : [];
  const files = Array.isArray(ev.files) ? ev.files : [];
  const externals = recipients.filter((r) => r?.type === 'EXTERNAL_EMAIL');
  const users = recipients.filter((r) => r?.type === 'USER');
  const n = recipients.length;
  const batched = n > 1;

  const card = el('div', 'wh-card wh-lbc');

  // Head — delivery-type pill + who + verified badge + ⓘ
  const head = el('div', 'wh-lbc-head');
  const pill = el('span', `wh-pill ${batched ? 'wh-pill--batched' : 'wh-pill--peruser'}`);
  pill.textContent = batched ? 'BATCHED' : 'PER-USER';
  const who = el('span', 'wh-lbc-who');
  who.textContent = batched ? `${n} recipients` : (recipients[0]?.name || recipients[0]?.email || '1 recipient');
  const badge = el('span', `wh-badge ${ev.verified ? 'wh-badge--ok' : 'wh-badge--warn'}`);
  badge.textContent = ev.verified ? '✓ verified' : '⚠ unverified';
  badge.title = ev.verifyReason || '';
  const eb = emailComposerBtn(ev);
  const pv = payloadViewer(ev);
  head.append(pill, who, badge, eb, pv.btn);
  card.appendChild(head);
  // (raw payload opens in a modal via pv.btn — no inline pane to survive the 4s poll re-render)

  // Subline — Liveboard · format · time (+ in-app tag)
  const sub = el('div', 'wh-lbc-sub');
  const lbName = p.metadataObject?.name || 'Scheduled Liveboard';
  const url = p.metadataObject?.url;
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
    const a = document.createElement('a'); a.className = 'wh-lbc-lb'; a.href = url; a.target = '_blank'; a.rel = 'noopener'; a.textContent = lbName;
    sub.appendChild(a);
  } else { const s = el('span', 'wh-lbc-lb'); s.textContent = lbName; sub.appendChild(s); }
  const bits = [String(sched.fileFormat || '').toUpperCase(), timeStr(ev.receivedAt)].filter(Boolean).join(' · ');
  if (bits) { const m = el('span', 'wh-lbc-meta'); m.textContent = bits; sub.appendChild(m); }
  const composed = !!data.__composed;
  if (composed) { const t = el('span', 'wh-lbc-tag'); t.textContent = 'in-app'; t.title = 'Composed in-app — simulates the webhook shape only; no real render, no per-user RLS.'; sub.appendChild(t); }
  card.appendChild(sub);

  // Body — one-line "why", chips, download. Composed (in-app) deliveries never actually rendered, so
  // they must NOT claim RLS was applied — they only illustrate the batching shape. Real deliveries
  // DID render per-user server-side, so those keep the RLS explanation.
  const body = el('div', 'wh-lbc-body');
  const why = el('div', 'wh-lbc-why');
  if (composed) {
    why.textContent = users.length && !externals.length
      ? 'Simulated per-user webhook — a real schedule would render this as each user (their RLS).'
      : externals.length && !users.length
        ? 'Simulated batched webhook — external recipients would share one owner-rendered copy.'
        : 'Simulated delivery — shows the webhook fan-out shape, not a real per-user render.';
  } else if (users.length && !externals.length) {
    why.textContent = users.length === 1
      ? `Rendered as ${users[0].name || users[0].email} — their own row-level-security view.`
      : 'Rendered per user — each gets their own row-level-security view.';
  } else if (externals.length && !users.length) {
    why.textContent = "One shared copy, built with the schedule owner's access.";
  } else if (externals.length && users.length) {
    why.textContent = "Mixed — users get their own RLS copies; external recipients share the owner's copy.";
  }
  if (why.textContent) body.appendChild(why);

  if (recipients.length) {
    const chips = el('div', 'wh-chips');
    const CAP = 200;
    recipients.slice(0, CAP).forEach((r) => chips.appendChild(recipientChip(r)));
    if (recipients.length > CAP) { const more = el('span', 'wh-chip-more'); more.textContent = `+${recipients.length - CAP} more`; chips.appendChild(more); }
    body.appendChild(chips);
  }

  if (files.length) {
    const dl = el('div', 'wh-lbc-dl');
    files.forEach((f) => {
      const a = document.createElement('a');
      a.className = 'wh-file'; a.href = `${API_BASE}${f.href}`; a.target = '_blank'; a.rel = 'noopener';
      a.textContent = `⬇  ${f.filename} · ${fmtBytes(f.size)}`;
      dl.appendChild(a);
    });
    body.appendChild(dl);
  }
  card.appendChild(body);
  return card;
}

function recipientChip(r) {
  const ext = r?.type === 'EXTERNAL_EMAIL';
  const chip = el('span', `wh-chip ${ext ? 'wh-chip--ext' : 'wh-chip--user'}`);
  const tag = el('span', 'wh-chip-tag'); tag.textContent = ext ? 'EXT' : 'USER';
  const name = el('span', 'wh-chip-name'); name.textContent = r?.name || r?.email || '—';
  chip.append(tag, name);
  if (r?.email && r.email !== name.textContent) { const em = el('span', 'wh-chip-email'); em.textContent = r.email; chip.appendChild(em); }
  if (r?.id) chip.title = `id: ${r.id}`;   // id in a tooltip, not inline (declutter)
  return chip;
}

// A summary strip aggregating every scheduled-Liveboard delivery in the inbox. Returns null when
// there are no such deliveries (so the KPI/generic views are untouched).
function batchingSummary(events) {
  const lb = events.filter(isLiveboardSchedule);
  if (!lb.length) return null;

  let batched = 0, perUser = 0;
  const deliveredUserIds = new Set(), scheduledUserIds = new Set();
  lb.forEach((ev) => {
    const data = ev.payload?.data || {};
    const recips = Array.isArray(data.recipients) ? data.recipients : [];
    if (recips.length > 1) batched++; else perUser++;
    recips.forEach((r) => { if (r?.type !== 'EXTERNAL_EMAIL' && r?.id) deliveredUserIds.add(String(r.id)); });
    (Array.isArray(data.scheduleDetails?.userIds) ? data.scheduleDetails.userIds : []).forEach((id) => scheduledUserIds.add(String(id)));
  });
  let missing = 0;
  scheduledUserIds.forEach((id) => { if (!deliveredUserIds.has(id)) missing++; });

  const wrap = el('div', 'wh-sum');
  const stats = el('div', 'wh-sum-stats');
  const tile = (num, label, cls) => {
    const t = el('div', `wh-sum-tile${cls ? ' ' + cls : ''}`);
    const nEl = el('span', 'wh-sum-num'); nEl.textContent = String(num);
    const lEl = el('span', 'wh-sum-label'); lEl.textContent = label;
    t.append(nEl, lEl); return t;
  };
  stats.append(
    tile(lb.length, lb.length === 1 ? 'webhook' : 'webhooks'),
    tile(batched, 'batched'),
    tile(perUser, 'per-user'),
  );
  if (missing > 0) {
    const t = tile(missing, 'no webhook', 'wh-sum-tile--warn');
    t.title = 'Scheduled users who produced no delivery — row-level security left them no data. Group-expanded members aren’t counted here.';
    stats.appendChild(t);
  }
  wrap.appendChild(stats);
  const cap = el('div', 'wh-sum-caption');
  cap.textContent = 'Each internal user gets their own RLS copy → one webhook each. External recipients share one copy → one webhook total.';
  wrap.appendChild(cap);
  return wrap;
}

// ── In-app recipient editor — compose a recipient mix and fire matching webhook deliveries ──────────
// Pure webhook simulation: POSTs to the local receiver (/api/webhook) one delivery per the batching
// rules (external batched, users per-webhook, groups expanded, blocked users skipped), each carrying a
// synthetic placeholder attachment. It deliberately does NOT call the export API (report/liveboard) —
// that renders as YOU, not per-recipient, so it can't represent RLS. Genuine per-user RLS renders come
// only from a real ThoughtSpot schedule. Browser-sent deliveries are unsigned → shown ⚠ unverified.
const composer = { emails: [], users: [], groups: [], blocked: [], message: '' };
let composerBuilt = false;

// A minimal valid single-page PDF as raw bytes (so the attachment opens in a browser).
function tinyPdfBrowser(text) {
  const esc = String(text).replace(/[()\\]/g, (c) => '\\' + c);
  const stream = `BT /F1 14 Tf 24 60 Td (${esc}) Tj ET`;
  const objs = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 420 120]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((off) => { pdf += `${String(off).padStart(10, '0')} 00000 n \n`; });
  pdf += `trailer\n<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  const bytes = new Uint8Array(pdf.length);
  for (let i = 0; i < pdf.length; i++) bytes[i] = pdf.charCodeAt(i) & 0xff;
  return bytes;
}

function toggleComposer() {
  const panel = $('#wh-composer');
  if (!panel) return;
  if (!composerBuilt) { buildComposer(panel); composerBuilt = true; }
  panel.hidden = !panel.hidden;
}

function renderComposerChips(key, chips, onChange) {
  chips.replaceChildren();
  const items = composer[key];
  if (!items.length) { const e = el('span', 'wh-comp-empty'); e.textContent = 'none yet'; chips.appendChild(e); return; }
  items.forEach((it, i) => {
    const chip = el('span', `wh-comp-chip wh-comp-chip--${key}`);
    const t = el('span', 'wh-comp-chip-t'); t.textContent = key === 'groups' ? `${it.name} · ${it.n}` : it;
    const x = el('button', 'wh-comp-x'); x.textContent = '×'; x.title = 'remove'; x.setAttribute('aria-label', 'remove');
    x.addEventListener('click', () => { items.splice(i, 1); renderComposerChips(key, chips, onChange); onChange?.(); });
    chip.append(t, x); chips.appendChild(chip);
  });
}

// Derive how the current recipient mix maps to webhook deliveries (pure — no DOM, no side effects).
// Mirrors composerSend's fan-out: external emails batch into ONE, each user/group-member is its own,
// blocked users are named on the schedule but produce nothing.
function composerPlan() {
  const groupMembers = composer.groups.reduce((s, g) => s + Math.max(0, g.n || 0), 0);
  const externalBatched = composer.emails.length ? 1 : 0;
  const perUser = composer.users.length + groupMembers;
  return { total: externalBatched + perUser, externalBatched, externalCount: composer.emails.length, perUser, blocked: composer.blocked.length };
}

// Live preview strip + Send-button label/enablement — recomputed on every recipient edit so the
// batching outcome is visible before you fire anything.
function updateComposerPreview(preview, send, real) {
  const p = composerPlan();
  send.textContent = p.total ? `Simulate ${p.total}` : 'Simulate';
  send.disabled = p.total === 0;
  if (real) real.disabled = p.total === 0;

  preview.replaceChildren();
  const arrow = el('span', 'wh-comp-preview-arrow'); arrow.textContent = '→';
  preview.appendChild(arrow);
  if (!p.total && !p.blocked) {
    const e = el('span', 'wh-comp-preview-empty'); e.textContent = 'Add a recipient to preview which webhooks fire.';
    preview.appendChild(e); return;
  }
  const lead = el('span', 'wh-comp-preview-lead');
  lead.textContent = p.total === 1 ? '1 webhook fires' : `${p.total} webhooks fire`;
  preview.appendChild(lead);
  const pill = (label, cls) => { const s = el('span', `wh-comp-pill ${cls}`); s.textContent = label; preview.appendChild(s); };
  if (p.externalBatched) pill(`1 batched · ${p.externalCount} external`, 'wh-comp-pill--ext');
  if (p.perUser) pill(`${p.perUser} per-user`, 'wh-comp-pill--user');
  if (p.blocked) pill(`${p.blocked} blocked → none`, 'wh-comp-pill--blocked');
}

function buildComposer(panel) {
  // Seed with the customer's setup so it's demo-ready — every field is editable.
  composer.emails = ['partner-a@example.com', 'partner-b@example.com'];
  composer.users = ['demo_user_a'];
  composer.groups = [{ name: 'demo_user_group', n: 2 }];
  composer.blocked = ['demo_user_blocked'];
  composer.message = 'Your scheduled Liveboard update from the Embed Playground demo.';

  panel.replaceChildren();

  // Header — title + a close affordance (matches the modal ✕ convention).
  const header = el('div', 'wh-comp-header');
  const htWrap = el('div', 'wh-comp-htext');
  const ht = el('div', 'wh-comp-title'); ht.textContent = 'Compose a delivery';
  const hs = el('div', 'wh-comp-hint'); hs.textContent = 'Fire a webhook per the batching rules, carrying a live export of the selected Liveboard.';
  htWrap.append(ht, hs);
  const close = el('button', 'wh-comp-close'); close.textContent = '✕'; close.title = 'Close'; close.setAttribute('aria-label', 'Close composer');
  close.addEventListener('click', () => { panel.hidden = true; });
  header.append(htWrap, close);
  panel.appendChild(header);

  const grid = el('div', 'wh-comp-grid');
  panel.appendChild(grid);

  // `refresh` is wired only after preview/send exist, but the fields (and their seed chips) are built
  // first — so hand them a stable indirection that always calls the CURRENT refresh, not the stub.
  let refresh = () => {};
  const onEdit = () => refresh();

  const field = (labelText, key, opts = {}) => {
    const wrap = el('div', `wh-comp-field wh-comp-field--${key}`);
    const lab = el('label', 'wh-comp-label');
    const strong = el('span', 'wh-comp-label-t'); strong.textContent = labelText; lab.appendChild(strong);
    if (opts.hint) { const h = el('span', 'wh-comp-label-h'); h.textContent = opts.hint; lab.appendChild(h); }
    wrap.appendChild(lab);
    const row = el('div', 'wh-comp-row');
    const inp = document.createElement('input'); inp.className = 'wh-comp-input'; inp.placeholder = opts.ph || '';
    row.appendChild(inp);
    let numInp = null;
    if (opts.num) {
      numInp = document.createElement('input');
      numInp.type = 'number'; numInp.min = '1'; numInp.value = '2'; numInp.className = 'wh-comp-num'; numInp.title = 'members';
      row.appendChild(numInp);
    }
    const add = el('button', 'wh-comp-add'); add.textContent = 'Add';
    const chips = el('div', 'wh-comp-chips');
    const addItem = () => {
      const v = inp.value.trim(); if (!v) return;
      if (key === 'groups') composer.groups.push({ name: v, n: Math.max(1, parseInt(numInp.value, 10) || 1) });
      else composer[key].push(v);
      inp.value = ''; renderComposerChips(key, chips, onEdit); onEdit(); inp.focus();
    };
    add.addEventListener('click', addItem);
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addItem(); } });
    row.appendChild(add);
    wrap.append(row, chips);
    grid.appendChild(wrap);
    renderComposerChips(key, chips, onEdit);
  };
  field('External emails', 'emails', { ph: 'partner@example.com', hint: 'batched into one webhook' });
  field('Internal users', 'users', { ph: 'demo_user_a', hint: 'one webhook each' });
  field('Groups', 'groups', { ph: 'group name', num: true, hint: 'expanded per member' });
  field('RLS-blocked', 'blocked', { ph: 'demo_user_blocked', hint: 'named, but get no webhook' });

  // Email message → the schedule's `description`, which ThoughtSpot renders as "Description: <text>"
  // in the notification email (real deliveries only). The rest of the email is ThoughtSpot's template.
  const msg = el('div', 'wh-comp-msg');
  const msgLab = el('label', 'wh-comp-label');
  const msgT = el('span', 'wh-comp-label-t'); msgT.textContent = 'Email message';
  const msgH = el('span', 'wh-comp-label-h'); msgH.textContent = 'shown as “Description:” in the email (real deliveries)';
  msgLab.append(msgT, msgH);
  const msgInput = document.createElement('textarea');
  msgInput.className = 'wh-comp-msg-input';
  msgInput.rows = 2;
  msgInput.placeholder = 'e.g. Your weekly Capstone sales summary — reply with any questions.';
  msgInput.value = composer.message || '';
  msgInput.addEventListener('input', () => { composer.message = msgInput.value; });
  msg.append(msgLab, msgInput);
  panel.appendChild(msg);

  const preview = el('div', 'wh-comp-preview');
  panel.appendChild(preview);

  const actions = el('div', 'wh-comp-actions');
  const send = el('button', 'wh-comp-send');
  send.title = 'Post synthetic deliveries to the local receiver — shows the fan-out shape only (⚠ unverified)';
  send.addEventListener('click', composerSend);
  const real = el('button', 'wh-comp-real');
  real.textContent = '⚡ Fire real delivery';
  real.title = 'Create a REAL ThoughtSpot schedule for the selected Liveboard + these recipients, then Send now';
  real.addEventListener('click', composerSendReal);
  const note = el('span', 'wh-comp-note');
  note.textContent = '“Simulate” posts synthetic deliveries to the local receiver (fan-out shape only, ⚠ unverified). “⚡ Fire real delivery” creates a REAL ThoughtSpot schedule for the selected Liveboard + these recipients (needs a Trusted-token connection; the users/groups/emails must exist on the instance) that AUTO-FIRES at the next 5-minute mark — no Send-now click; the email(s) and webhook arrive together, ✓ verified.';
  actions.append(send, real, note);
  panel.appendChild(actions);

  refresh = () => updateComposerPreview(preview, send, real);
  refresh();
}

async function composerPost(recipients, userIds, groupIds, ctx) {
  const host = (ctx.host || '').replace(/\/+$/, '');
  // Shape matches the official LIVEBOARD_SCHEDULE payload (developers.thoughtspot.com/docs/webhooks-lb-payload).
  const meta = {
    eventType: 'LIVEBOARD_SCHEDULE',
    schemaVersion: '1.0',
    source: { applicationName: 'ThoughtSpot', applicationUrl: host || undefined, orgId: '0' },
    actor: { actorType: 'SYSTEM' },
    metadataObject: {
      objectType: 'LIVEBOARD', id: ctx.lbId || undefined, name: ctx.lbName,
      ...(host && ctx.lbId ? { url: `${host}/#/pinboard/${ctx.lbId}` } : {}),
    },
    data: {
      scheduleDetails: {
        name: `${ctx.lbName} — webhook demo`, fileFormat: 'pdf', status: 'SUCCESS',
        userIds, groupIds, emailIds: [],
      },
      recipients,
      channelType: 'webhook', communicationType: 'LiveboardSchedules',
      __composed: true,   // private marker so the UI can tag in-app-composed deliveries (not in the real schema)
    },
  };
  const who = recipients.map((r) => r.name || r.email).join(', ');
  const fd = new FormData();
  fd.append('payload', JSON.stringify(meta));
  // Synthetic attachment labelled with its recipient(s). The composer never calls the export API
  // (report/liveboard) — that renders as YOU, not per-recipient. Real per-user RLS renders come from
  // an actual ThoughtSpot schedule.
  fd.append('file', new Blob([tinyPdfBrowser(`${ctx.lbName} — copy for: ${who}`)], { type: 'application/pdf' }), `${ctx.lbName}.pdf`);
  try {
    const res = await fetch(`${API_BASE}/api/webhook`, { method: 'POST', body: fd });
    if (res.status === 403) return 403;
    return res.ok;
  } catch (_) { return false; }
}

async function composerSend() {
  const deliveries = [];
  if (composer.emails.length) deliveries.push(composer.emails.map((e) => ({ type: 'EXTERNAL_EMAIL', email: e, name: e })));
  composer.users.forEach((u) => deliveries.push([{ type: 'USER', id: `u-${u}`, name: u, email: `${u}@example.com` }]));
  composer.groups.forEach((g) => {
    for (let i = 1; i <= g.n; i++) deliveries.push([{ type: 'USER', id: `u-${g.name}-${i}`, name: `${g.name}_member_${i}`, email: `member${i}@example.com` }]);
  });
  if (!deliveries.length) { toast('Add at least one recipient first', 'warn'); return; }

  const s = getState();
  const lbId = s.liveboardId;
  const lbName = (discovered.liveboards || []).find((l) => l.id === lbId)?.name || 'Liveboard';

  // Webhook-only: fire the deliveries at the local receiver. We intentionally do NOT call the export
  // API (report/liveboard) — it renders as the connected user, not per-recipient, so it can't show
  // RLS. The lbId/lbName below only populate the payload's metadataObject (which Liveboard fired it);
  // the attachment is a labelled placeholder. Real per-user RLS comes from a live ThoughtSpot schedule.
  const userIds = [...composer.users.map((u) => `u-${u}`), ...composer.blocked.map((b) => `u-${b}`)];
  const groupIds = composer.groups.map((g) => `g-${g.name}`);
  const ctx = { lbName, lbId, host: s.host };

  let sent = 0;
  for (const recips of deliveries) {
    const r = await composerPost(recips, userIds, groupIds, ctx);   // eslint-disable-line no-await-in-loop
    if (r === 403) { toast('Receiver is off — start with TS_ALLOW_WEBHOOK_SINK=true', 'warn'); return; }
    if (r) sent++;
  }
  toast(`Fired ${sent} simulated deliver${sent === 1 ? 'y' : 'ies'}${composer.blocked.length ? ` · ${composer.blocked.length} blocked → none` : ''}`, 'success');
  startWebhookPolling();
  fetchWebhookEvents();
}

// Create a REAL ThoughtSpot schedule for the app-selected Liveboard + composed recipients, set to
// AUTO-FIRE at the next 5-minute mark — so no Send-now click is needed; it runs on its own within a
// few minutes and sends the email(s) AND the webhook together. ThoughtSpot's cadence minute must be a
// multiple of 5 (there's no REST "run now" and no sub-5-min granularity), so that's the fastest
// hands-off option. Needs a trusted-auth session (the relay forwards the caller's own token).
async function composerSendReal() {
  const s = getState();
  const lbId = s.liveboardId;
  if (!lbId) { toast('Select a Liveboard in the app first (Object section).', 'warn'); return; }
  if (!Discovery.hasBearerToken()) {
    toast('Real deliveries need a REST session — connect with “Auth: Trusted token”.', 'warn'); return;
  }
  const emails = [...composer.emails];
  const principals = [
    ...composer.users.map((u) => ({ identifier: u, type: 'USER' })),
    ...composer.blocked.map((b) => ({ identifier: b, type: 'USER' })), // named on the schedule; RLS yields no webhook
    ...composer.groups.map((g) => ({ identifier: g.name, type: 'USER_GROUP' })),
  ];
  if (!emails.length && !principals.length) { toast('Add at least one recipient first', 'warn'); return; }

  // Next 5-minute boundary in UTC with ≥60s lead so the scheduler reliably catches it. Pin the
  // day-of-month to that date so it fires once soon (then only monthly), not every single day.
  let t = new Date(Date.now() + 60 * 1000);
  t.setUTCSeconds(0, 0);
  t.setUTCMinutes(Math.ceil(t.getUTCMinutes() / 5) * 5);
  if (t.getTime() - Date.now() < 60 * 1000) t = new Date(t.getTime() + 5 * 60 * 1000);
  const hour = t.getUTCHours(), minute = t.getUTCMinutes();
  const fireHM = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} UTC`;
  const mins = Math.max(1, Math.round((t.getTime() - Date.now()) / 60000));

  const lbName = (discovered.liveboards || []).find((l) => l.id === lbId)?.name || 'Liveboard';
  const schedName = `Webhook demo — ${lbName} — ${Date.now()}`;
  const body = {
    name: schedName,
    // description is REQUIRED and is the ONLY custom text ThoughtSpot puts in the email ("Description: …").
    description: (composer.message || '').trim() || 'Scheduled Liveboard update from the Embed Playground.',
    metadata_type: 'LIVEBOARD',
    metadata_identifier: lbId,
    file_format: 'PDF',
    time_zone: 'Etc/UTC',
    frequency: { cron_expression: { second: '0', minute: String(minute), hour: String(hour), day_of_month: String(t.getUTCDate()), month: '*', day_of_week: '?' } },
    // pdf_options.page_footer_text also accepts custom text (in the attached PDF's footer).
    recipient_details: { ...(emails.length ? { emails } : {}), ...(principals.length ? { principals } : {}) },
    pdf_options: { complete_liveboard: true, include_cover_page: true, include_page_number: true },
  };

  const done = showBusy('Creating a real auto-firing schedule…');
  let res;
  try {
    res = await Discovery.createSchedule(s.host, body);
  } catch (err) {
    // createSchedule can throw (relay unreachable, network) — otherwise the busy toast hangs forever.
    res = { ok: false, error: err?.message || String(err) };
  }
  if (!res.ok) {
    const reason = String(res.error || 'unknown error');
    done('Schedule failed — details below', 'error');
    logEvent('Webhook', `✗ schedules/create: ${reason}`);
    showRealScheduleError(reason);   // persistent, so a long/important message doesn't vanish with the toast
    return;
  }
  done(`Scheduled — auto-fires ~${fireHM} (~${mins} min), no click needed`, 'success');
  logEvent('Webhook', `✓ schedule "${schedName}" auto-fires ${fireHM} (${res.id || 'id n/a'})`);
  showRealScheduleHint(schedName, fireHM, mins, s.host, lbId);
  startWebhookPolling();
}

// Inline confirmation shown in the composer after a real auto-firing schedule is created.
function showRealScheduleHint(schedName, fireHM, mins, host, lbId) {
  const panel = $('#wh-composer');
  if (!panel) return;
  let hint = panel.querySelector('.wh-comp-realhint');
  if (!hint) { hint = el('div', 'wh-comp-realhint'); panel.appendChild(hint); }
  hint.className = 'wh-comp-realhint';   // reset in case a prior attempt left the --error styling
  hint.replaceChildren();
  const t = el('div', 'wh-comp-realhint-t');
  t.textContent = `✓ Real schedule created — auto-fires at ~${fireHM} (~${mins} min). No Send-now needed.`;
  const b = el('div', 'wh-comp-realhint-b');
  b.textContent = 'Keep this tab open and watch the inbox — the email(s) and the webhook (✓ verified) fire together when it runs. Don’t want to wait? Open the Liveboard’s Schedules and click Send now for an instant fire.';
  hint.append(t, b);
  const h = (host || '').replace(/\/+$/, '');
  if (h && lbId) {
    const a = document.createElement('a');
    a.className = 'wh-link'; a.href = `${h}/#/pinboard/${lbId}`; a.target = '_blank'; a.rel = 'noopener';
    a.textContent = 'Open Liveboard → Send now (instant)';
    hint.appendChild(a);
  }
}

// Persistent error surfaced in the composer when a real schedule create fails — the toast is too brief
// for a real TS error. reason is upstream text → textContent (never innerHTML). Reuses the hint slot so
// a prior success/error box doesn't linger.
function showRealScheduleError(reason) {
  const panel = $('#wh-composer');
  if (!panel) return;
  let box = panel.querySelector('.wh-comp-realhint');
  if (!box) { box = el('div', 'wh-comp-realhint'); panel.appendChild(box); }
  box.className = 'wh-comp-realhint wh-comp-realhint--error';
  box.replaceChildren();
  const t = el('div', 'wh-comp-realhint-t');
  t.textContent = '✗ Schedule create failed';
  const b = el('div', 'wh-comp-realhint-b');
  b.textContent = reason;   // the exact upstream reason (now legible, no more "[object Object]")
  const tip = el('div', 'wh-comp-realhint-b');
  tip.textContent = 'Common causes: a recipient user/group that doesn’t exist on this instance, the connected user lacking schedule/admin privileges, or the Liveboard not being schedulable. The full reason is also in the Event Log.';
  box.append(t, b, tip);
}

function genericBody(payload) {
  const pre = el('pre', 'wh-json');
  let text;
  try { text = JSON.stringify(payload, null, 2); } catch (_) { text = String(payload); }
  if (text && text.length > 4000) text = text.slice(0, 4000) + '\n… (truncated)';
  pre.textContent = text;   // textContent — never innerHTML for payload data
  return pre;
}

// ── Toast ─────────────────────────────────────────────────────────────────
function toast(msg, type = 'warn') {
  const c = $('#toast-container');
  const t = el('div', `toast toast-${type}`);
  t.textContent = msg; // msg may contain upstream TS error text — must not be parsed as HTML
  c.appendChild(t);
  requestAnimationFrame(() => requestAnimationFrame(() => t.classList.add('show')));
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 250); }, 3200);
}

// Persistent "busy" toast with a spinner — for long operations (REST exports, PDF builds) that
// otherwise give no feedback, especially when fired from a custom action inside the embed. It stays
// up until you call the returned done(finalMsg?, type?): with a message it swaps into a short-lived
// result toast, with no args it just dismisses. Always call done() on every exit path.
function showBusy(msg) {
  const c = $('#toast-container');
  const t = el('div', 'toast toast-busy');
  const sp = el('span', 'toast-spinner');
  const lbl = el('span', 'toast-busy-label');
  lbl.textContent = msg; // may contain upstream text — keep as textContent
  t.append(sp, lbl);
  c.appendChild(t);
  requestAnimationFrame(() => requestAnimationFrame(() => t.classList.add('show')));
  let closed = false;
  return (finalMsg, type = 'success') => {
    if (closed) return;
    closed = true;
    if (finalMsg) {
      sp.remove();
      t.className = `toast toast-${type} show`;
      lbl.textContent = finalMsg;
      setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 250); }, 2600);
    } else {
      t.classList.remove('show');
      setTimeout(() => t.remove(), 250);
    }
  };
}

/** Trigger a browser download of a Blob with the given filename. */
function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// ═══ INSPECTOR — one contextual options panel ═════════════════════════════════
// A repaint replaces the buttons; put focus back on the same logical one (data-focus-key), else the first
// enabled keyed button, else the Liveboard container.
function renderInspector() {
  const a = document.activeElement, body = $('#insp-body');
  const fk = a && a !== document.body && body.contains(a) ? a.dataset.focusKey : '';
  renderInspectorBody();
  if (!fk) return;
  const ok = (b) => b && !b.disabled && b.getClientRects().length;
  const sel = [...body.querySelectorAll('[data-focus-key]')];
  (sel.find(b => b.dataset.focusKey === fk && ok(b)) || sel.find(ok) || ccFocusTarget())?.focus();
}
function renderInspectorBody() {
  const s = getState();
  const body = $('#insp-body');
  body.innerHTML = '';
  // Make the connection state legible from the panel itself: while disconnected the data
  // pickers are disabled, so say why up front instead of leaving a dead-looking dropdown.
  $('#inspector').dataset.connected = String(connected);
  if (!connected) {
    const off = el('div', 'insp-offline');
    off.textContent = 'Not connected — options are browsable, but data objects load after you connect above.';
    body.appendChild(off);
  }
  const groupLbl = (t) => el('div', 'insp-group-lbl', t);
  if (s.section === 'ai-insights') {
    body.appendChild(sectionObject(s));         // Worksheet / Model picker (the metadata_identifier)
    body.appendChild(sectionAiControls(s));
    $('#insp-reset').onclick = () => { aiQuery = ''; renderInspector(); render(); };
    return;
  }
  if (s.section === 'spotter-chat') {
    renderMcpInspector(s, body);
    return;
  }
  // Read-only + Edit Columns / Personal copy: the Liveboard picker, the section's own panel, plus styles.
  // Their action sets are pinned allowlists, so the filter / action / host-event knobs don't apply.
  if (s.section === 'custom-columns' || s.section === 'personal-copy') {
    body.appendChild(groupLbl('Data'));
    body.appendChild(sectionObject(s));
    body.appendChild(s.section === 'custom-columns' ? sectionColumnPrefs(s) : sectionPersonalCopy(s));
    body.appendChild(groupLbl('Appearance'));
    body.appendChild(sectionStyles(s));
    $('#insp-reset').onclick = () => { setState({ flags: { ...s.flags, [s.section]: {} } }); renderInspector(); render(); };
    return;
  }
  if (s.section === 'ai-highlights') {
    const aiNote = el('div', 'sec-note');
    aiNote.textContent = 'Renders the selected Liveboard, then fires HostEvent.AIHighlights to open the insights panel automatically. Requires AI Highlights + KPI anomaly detection enabled on the instance (admin); SDK ≥ 1.44 / TS ≥ 10.15.';
    body.appendChild(aiNote);
  }
  // Sections are grouped by intent — Data (what renders), Behavior (how it acts),
  // Appearance (how it looks) — so first-time users know where to start.
  body.appendChild(groupLbl('Data'));
  body.appendChild(sectionObject(s));
  if (s.section === 'liveboard-custom') body.appendChild(sectionCfbSetup());
  if (s.section === 'drillthrough') body.appendChild(sectionDrillthrough(s));
  if (['liveboard', 'liveboard-custom', 'viz', 'fullapp', 'ai-highlights', 'drillthrough'].includes(s.section)) body.appendChild(sectionFilters(s));
  if (['search', 'liveboard', 'liveboard-custom', 'viz', 'ai-highlights', 'drillthrough'].includes(s.section)) body.appendChild(sectionParams(s));
  body.appendChild(groupLbl('Behavior'));
  if ((DISPLAY[s.section] || []).length) body.appendChild(sectionDisplay(s));
  if (s.section === 'spotter') body.appendChild(sectionSampleQs(s));
  body.appendChild(sectionActions(s));
  if (['liveboard', 'liveboard-custom', 'viz', 'fullapp', 'ai-highlights'].includes(s.section)) body.appendChild(sectionCustomActions(s));
  if (['liveboard', 'liveboard-custom', 'viz', 'ai-highlights'].includes(s.section)) body.appendChild(sectionExport(s));
  body.appendChild(sectionHostEvents(s));
  body.appendChild(groupLbl('Appearance'));
  body.appendChild(sectionStyles(s));
  $('#insp-reset').onclick = () => {
    setState({ flags: { ...s.flags, [s.section]: {} }, hiddenActions: [], disabledActions: [], disabledActionReason: '' });
    renderInspector(); render();
  };
}

// Which accordion sections are expanded — persisted across inspector re-renders.
const openAccordions = new Set(['Data object']);

/** Collapsible accordion section. */
/**
 * Inspector for the Spotter Chat (MCP) section.
 *
 * The MCP chat is NOT an SDK embed, so none of the usual embed knobs apply — no
 * visibleActions, no runtime filters, no HostEvents. What IS customizable splits
 * three ways, and the panel is grouped to say so:
 *   • the SESSION      — which data source create_analysis_session pins to
 *   • the TRANSCRIPT   — what our own chat surface does with the streamed events
 *   • the ANSWER FRAME — AutoMCPFrameRendererViewConfig, the one genuinely
 *     SDK-shaped surface (it inherits this page's init() theme + customizations)
 * plus a read-only view of the relay itself, so the live tool list is visible
 * rather than guessed at.
 */
function renderMcpInspector(s, body) {
  const note = el('div', 'sec-note');
  note.textContent = 'Your own chat UI over the Spotter 3 MCP server (create_analysis_session → send_session_message → '
    + 'get_session_updates), relayed by the local server over SSE. It runs as YOU — the relay forwards the token from '
    + 'your current connection (trusted auth, or the one behind your browser session) and never mints, so your object '
    + 'access and RLS apply. Vendor terms in the streamed prose are rewritten from lib/spotter-mcp/labels.json; URLs '
    + 'and answer iframes are never touched.';
  body.appendChild(note);

  // Every pref below re-mounts the panel, which starts a NEW analysis session.
  // Say so once here rather than repeating it on each field.
  const remount = () => { renderInspector(); render(); };

  // ── Session ────────────────────────────────────────────────────────────────
  // Data source is OPTIONAL here (unlike every embed section): with none pinned,
  // Spotter picks a source per question — so the picker carries an explicit "Auto".
  const src = el('div', 'sec-body');
  src.appendChild(labeledSelect('Data source (optional)', s.worksheetId,
    [{ id: '', name: 'Auto — let Spotter choose' }, ...(discovered.worksheets || [])],
    v => { setState({ worksheetId: v }); remount(); },
    'Pins every analysis session to one Worksheet/Model (create_analysis_session data_source_id).',
    !connected, true));

  // System context: standing instructions forwarded as send_session_message
  // additional_context on EVERY turn — the persona surface for a real embed
  // ("answer in French", "you are advising the CFO — lead with risk").
  const ctxLbl = el('label', 'sec-note');
  ctxLbl.textContent = 'System context (persona)';
  const ctxArea = document.createElement('textarea');
  ctxArea.className = 'inp smcp-ctx';
  ctxArea.rows = 3;
  ctxArea.placeholder = 'e.g. Answer in French. Keep answers under three sentences.';
  ctxArea.value = mcpPrefs.systemContext;
  ctxArea.addEventListener('change', () => { mcpPrefs.systemContext = ctxArea.value; remount(); });
  const ctxNote = el('div', 'sec-note');
  ctxNote.textContent = 'Sent with every question as send_session_message additional_context. Steers tone, language, '
    + 'and framing; it cannot grant access to data the signed-in user can’t already see.';
  src.append(ctxLbl, ctxArea, ctxNote);
  body.appendChild(accordion('Session', 'create_analysis_session', src, true));
  body.appendChild(sectionSampleQs(s));

  // ── Transcript ─────────────────────────────────────────────────────────────
  const chat = el('div', 'sec-body');
  chat.appendChild(toggleField('Show reasoning', mcpPrefs.showThinking,
    v => { mcpPrefs.showThinking = v; remount(); },
    'Updates flagged is_thinking are the agent reasoning about the question. Shown folded into a '
    + '“Reasoning” disclosure; off drops them entirely and only the answer prose renders.'));
  chat.appendChild(toggleField('Stream tokens', mcpPrefs.streamChunks,
    v => { mcpPrefs.streamChunks = v; remount(); },
    'On, text_chunk updates are relayed as they arrive (token by token). Off, the relay parks each '
    + 'lane’s chunks and releases them only at a message boundary — same content, delivered whole.'));
  chat.appendChild(enumSelect('Poll interval', String(mcpPrefs.pollIntervalMs),
    [300, 600, 1000, 2000].map(v => ({ value: String(v), label: `${v} ms` })),
    v => { mcpPrefs.pollIntervalMs = Number(v); remount(); },
    'How often the relay calls get_session_updates. There is no push channel — the MCP session is '
    + 'polled, so this is the real floor on how fast tokens can reach the page.'));
  body.appendChild(accordion('Transcript', 'get_session_updates', chat, true));

  // ── Labels ─────────────────────────────────────────────────────────────────
  // The substitution layer, editable per browser. Sent with each question and merged
  // over labels.json server-side, so trying a relabel never means editing a file.
  const labels = el('div', 'sec-body');
  const labelNote = el('div', 'sec-note');
  labelNote.textContent = 'Rewrites vendor terms in the streamed prose and answer titles — “Liveboard” → “Dashboard”, '
    + 'and so on. Matches on word boundaries, so “Spotters” is left alone, and it holds back a partial tail so a term '
    + 'split across two chunks still matches. URLs and iframe content are NEVER substituted: text inside an answer '
    + 'frame is real ThoughtSpot UI, governed by the Embed SDK’s stringIDs instead.';
  labels.appendChild(labelNote);

  const rows = el('div', 'mcp-labels');
  // Seed from the server's file the first time, so the editor starts from what is
  // actually in effect rather than from an empty box. The draft lives OUTSIDE this
  // render (module-level) because renderInspector() rebuilds the whole panel: a
  // fresh, still-unnamed row must survive that rebuild — deriving the rows from the
  // committed labels alone filtered the new blank row straight back out, which is
  // why "+ Add label" used to do nothing.
  if (!mcpLabelsDraft) {
    const current = mcpPrefs.labels ?? (mcpHealth && !mcpHealth.error ? mcpHealth.labels : null) ?? {};
    mcpLabelsDraft = Object.entries(current);
  }
  const draft = mcpLabelsDraft;
  const commit = () => {
    const next = {};
    for (const [from, to] of draft) if (from.trim()) next[from.trim()] = to.trim();
    mcpPrefs.labels = Object.keys(next).length ? next : null;
    remount();
  };
  draft.forEach((pair, i) => {
    const row = el('div', 'mcp-label-row');
    const from = el('input', 'inp'); from.type = 'text'; from.value = pair[0]; from.placeholder = 'Liveboard';
    const to = el('input', 'inp'); to.type = 'text'; to.value = pair[1]; to.placeholder = 'Dashboard';
    from.addEventListener('change', () => { draft[i][0] = from.value; commit(); });
    to.addEventListener('change', () => { draft[i][1] = to.value; commit(); });
    const rm = el('button', 'mcp-label-x', '×');
    rm.type = 'button';
    rm.title = 'Remove';
    rm.addEventListener('click', () => { draft.splice(i, 1); commit(); });
    row.append(from, el('span', 'mcp-label-arrow', '→'), to, rm);
    rows.appendChild(row);
  });
  labels.appendChild(rows);

  const addLbl = el('button', 'sec-add', '+ Add label');
  addLbl.type = 'button';
  addLbl.addEventListener('click', () => { draft.push(['', '']); renderInspector(); });
  labels.appendChild(addLbl);

  if (mcpPrefs.labels) {
    const revert = el('button', 'sec-add', 'Reset to labels.json');
    revert.type = 'button';
    revert.addEventListener('click', () => { mcpPrefs.labels = null; mcpLabelsDraft = null; remount(); });
    labels.appendChild(revert);
  }
  body.appendChild(accordion('Labels', mcpPrefs.labels ? 'overridden' : 'labels.json', labels));

  // ── Answer frame ───────────────────────────────────────────────────────────
  const frame = el('div', 'sec-body');
  const frameNote = el('div', 'sec-note');
  frameNote.textContent = 'Answers arrive as an iframe_url carrying the MCP server’s tsmcp=true marker — not a usable '
    + 'embed URL. startAutoMCPFrameRenderer() watches the DOM and swaps each marker iframe for a real embed, merging '
    + 'this page’s init() config over the marker’s own params — so the auth type, theme, and anything set under '
    + 'Custom styles already apply to these charts.';
  frame.appendChild(frameNote);
  frame.appendChild(enumSelect('Frame height', String(mcpPrefs.frameHeight),
    [{ value: 'auto', label: 'Auto — grow to the chart' },
      ...[320, 440, 560, 700].map(v => ({ value: String(v), label: `${v} px` }))],
    v => { mcpPrefs.frameHeight = v === 'auto' ? 'auto' : Number(v); remount(); },
    'AutoMCPFrameRendererViewConfig.frameParams.height. Auto starts compact and resizes each frame '
    + 'from the EMBED_HEIGHT the embedded app reports — a KPI answer settles near 200px, a chart near '
    + '600 — falling back to the starting height if the app never reports one.'));
  frame.appendChild(toggleField('Hide search tokens', mcpPrefs.hideTokens,
    v => { mcpPrefs.hideTokens = v; remount(); },
    'Hides the token chips above each answer (e.g. “sales”, “date = last year”) with a per-embed '
    + 'customizations rules_UNSTABLE rule on [data-testid="answer-sage-tokens"]. Unstable: the selector '
    + 'may change across ThoughtSpot releases.'));
  body.appendChild(accordion('Answer frame', 'startAutoMCPFrameRenderer', frame));

  // ── Liveboard ──────────────────────────────────────────────────────────────
  const lb = el('div', 'sec-body');
  const lbNote = el('div', 'sec-note');
  lbNote.textContent = 'Liveboard creation is NOT part of the analysis session — ask the in-session agent for one and it '
    + 'will correctly say it can’t. It is a separate MCP tool, create_dashboard(title, answers, note_tile), which the '
    + 'panel calls with the answer_ids you leave ticked. Needs content-creation privileges on the instance.';
  lb.appendChild(lbNote);
  const lbLimits = el('div', 'sec-note');
  lbLimits.textContent = 'Those three arguments are the WHOLE customization surface — create_dashboard takes no layout, '
    + 'tile size, tab, tag or sharing options. Anything past them (resizing tiles, adding filters, sharing) happens on '
    + 'the Liveboard afterwards, in ThoughtSpot or via the metadata REST APIs.';
  lb.appendChild(lbLimits);
  lb.appendChild(textField('Default Liveboard name', mcpPrefs.liveboardName,
    v => { mcpPrefs.liveboardName = v; remount(); }, 'Spotter session'));
  body.appendChild(accordion('Liveboard', 'create_dashboard', lb));

  // ── Relay (read-only) ──────────────────────────────────────────────────────
  // The tool list is the answer to "what can this MCP server actually do?", and it
  // varies by api-version — so read it from the live endpoint instead of asserting it.
  const relay = el('div', 'sec-body');
  const relayOut = el('div', 'sec-note smcp-relay-out');
  const paintHealth = () => {
    relayOut.textContent = mcpHealth
      ? (mcpHealth.error
        ? `✗ ${mcpHealth.error}`
        : `endpoint ${mcpHealth.mcpUrl}\nhost ${mcpHealth.host}\ntools: ${(mcpHealth.tools || []).join(', ') || '(none)'}`)
      : 'Not checked yet — the tool list depends on the api-version in TS_MCP_URL.';
  };
  paintHealth();
  const check = el('button', 'sec-add', 'Check relay');
  check.type = 'button';
  check.addEventListener('click', async () => {
    check.disabled = true;
    relayOut.textContent = 'Checking…';
    try {
      const cred = await resolveTsBearer();
      if (!cred.ok) throw new Error(cred.error);
      const r = await fetch(`${API_BASE}/api/spotter-mcp/health?tsHost=${encodeURIComponent(s.host || '')}`,
        { headers: { Authorization: `Bearer ${cred.token}` } });
      mcpHealth = await r.json();
      if (!r.ok) mcpHealth = { error: mcpHealth?.message || mcpHealth?.error || `HTTP ${r.status}` };
    } catch (err) {
      mcpHealth = { error: String(err.message || err) };
    }
    paintHealth();
    check.disabled = false;
  });
  relay.append(check, relayOut);
  body.appendChild(accordion('Relay', '/api/spotter-mcp/health', relay));

  // ── Docs (read-only) ─────────────────────────────────────────────────────────
  // Pointers out to ThoughtSpot's own Spotter 3 MCP references, so the page links to
  // the source of truth rather than restating it. http(s)-guarded like every external
  // href here.
  const docs = el('div', 'sec-body');
  docs.appendChild(el('div', 'sec-note', 'ThoughtSpot’s own references for the Spotter 3 MCP server and a sample agent.'));
  [
    ['Spotter 3 MCP tool reference', 'https://developers.thoughtspot.com/docs/mcp-tool-reference-spotter3'],
    ['Sample: Python + React agent UI', 'https://github.com/thoughtspot/developer-examples/blob/main/mcp/python-react-agent-simple-ui/README.md'],
  ].forEach(([label, url]) => {
    const href = safeNavUrl(url);
    if (!href) return;
    const a = el('a', 'sty-tb-link');
    a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
    a.innerHTML = `<span>${label}</span><span class="sty-tb-arrow">↗</span>`;
    docs.appendChild(a);
  });
  body.appendChild(accordion('Docs', 'developers.thoughtspot.com', docs));

  $('#insp-reset').onclick = () => { destroySpotterMcp(); renderInspector(); render(); };
}

function accordion(title, count, contentEl, openByDefault = false) {
  const wrap = el('div', 'acc');
  const head = el('button', 'acc-head', `<span>${title}</span><span class="acc-r"><span class="acc-count">${count || ''}</span><span class="acc-chev">›</span></span>`);
  head.type = 'button';
  const body = el('div', 'acc-body');
  body.appendChild(contentEl);
  if (openByDefault) openAccordions.add(title);
  const isOpen = openAccordions.has(title);
  if (isOpen) wrap.classList.add('open');
  head.setAttribute('aria-expanded', String(isOpen));
  head.addEventListener('click', () => {
    const nowOpen = wrap.classList.toggle('open');
    head.setAttribute('aria-expanded', String(nowOpen));
    nowOpen ? openAccordions.add(title) : openAccordions.delete(title);
  });
  wrap.append(head, body);
  return wrap;
}

function labeledSelect(label, value, options, onChange, hint, disabled = false, allowCustom = false) {
  const f = el('div', 'fld');
  f.appendChild(el('label', 'fld-lbl', label));
  f.appendChild(customSelect(value, options, onChange, disabled, allowCustom));
  if (hint) f.appendChild(el('div', 'fld-hint', hint));
  return f;
}

// Custom dropdown replacing native <select>. Native selects open a macOS popup that aligns
// the selected row to the cursor, so long lists (e.g. all liveboards) overflow off the top of
// the screen. This panel is position:fixed (so the inspector's overflow:auto can't clip it),
// stays inside the viewport, flips up when there's no room below, and is searchable + scrollable.
// `allowCustom` opts a picker into manual GUID entry: the panel stays reachable while the object
// lists are unavailable (CORS-blocked or not-yet-connected instance), the filter also matches ids,
// and typed text can be committed directly as the value.
function customSelect(value, options, onChange, disabled = false, allowCustom = false) {
  const wrap = el('div', 'sel');
  const current = options.find(o => o.id === value);
  const btn = el('button', 'sel-btn'); btn.type = 'button';
  // A value that isn't in `options` (undiscovered GUID, CORS-blocked list, shared link) must show
  // the raw id — not "— select —", which reads as "nothing is selected".
  btn.textContent = current ? current.name : (value || '— select —');
  if (!value) btn.classList.add('sel-btn--placeholder');
  else if (!current) { btn.classList.add('sel-btn--rawid'); btn.title = value; }
  // `disabled` means "no list to pick from". When manual GUID entry is allowed that is exactly when
  // the panel is MOST useful (CORS-blocked instance), so only the non-custom pickers go inert.
  if (disabled && !allowCustom) { btn.disabled = true; wrap.appendChild(btn); return wrap; }
  if (disabled) btn.classList.add('sel-btn--guidonly');

  const panel = el('div', 'sel-panel'); panel.hidden = true;
  const search = el('input', 'sel-search'); search.type = 'text'; search.placeholder = 'Search…';
  search.maxLength = 128;   // state.js sanitize caps ids at 128
  search.setAttribute('aria-label', allowCustom ? 'Search or paste a GUID' : 'Search');
  if (allowCustom) search.placeholder = 'Search or paste a GUID…';
  const list = el('div', 'sel-list');
  if (disabled && allowCustom) {
    const note = document.createElement('div');
    note.className = 'sel-note';
    note.textContent = 'Not connected: paste a GUID below.';
    panel.append(note, search, list);
  } else {
    panel.append(search, list);
  }

  let lastMatches = [];   // options currently visible
  let lastCustom = '';    // typed text the custom row would commit ('' = no row shown)

  const renderList = (q = '') => {
    list.innerHTML = '';
    const trimmed = q.trim();
    const ql = trimmed.toLowerCase();
    const all = [{ id: '', name: '— select —' }, ...options];
    const matches = all.filter(o => !ql || o.name.toLowerCase().includes(ql) || (o.id && o.id.toLowerCase().includes(ql)));
    lastMatches = matches.filter(o => o.id);
    if (!matches.length && !(allowCustom && trimmed)) list.appendChild(el('div', 'sel-empty', 'No matches'));
    matches.forEach(o => {
      const item = el('div', 'sel-item' + (o.id === value ? ' sel-item--active' : ''));
      item.textContent = o.name;
      item.addEventListener('click', () => { close(); onChange(o.id); });
      list.appendChild(item);
    });
    lastCustom = '';
    // The commit row appears only for id-shaped text (no whitespace, 8+ chars) that matches no
    // option name, so a partial name like "sale" or "Q3 rev" can never be committed as a GUID.
    const exactMatch = options.some(o => o.id.toLowerCase() === ql);
    const nameMatch = options.some(o => o.name.toLowerCase().includes(ql));
    if (allowCustom && trimmed && !exactMatch && !nameMatch && /^\S{8,}$/.test(trimmed)) {
      lastCustom = trimmed;
      const custom = document.createElement('div');
      custom.className = 'sel-item sel-item--custom';
      // textContent/createTextNode throughout — `trimmed` is user input, never HTML.
      const icon = document.createElement('span'); icon.className = 'sel-item-custom-icon'; icon.textContent = '↵'; icon.setAttribute('aria-hidden', 'true');
      const strong = document.createElement('strong'); strong.textContent = trimmed;
      custom.append(icon, document.createTextNode(' Use "'), strong, document.createTextNode('"'));
      // close() BEFORE onChange — the Liveboard onChange calls renderInspector(), which tears
      // this node down; the existing item click relies on the same ordering.
      custom.addEventListener('click', () => { close(); onChange(trimmed); });
      list.appendChild(custom);
    }
  };

  function position() {
    const r = btn.getBoundingClientRect();
    panel.style.left = `${r.left}px`;
    panel.style.width = `${r.width}px`;
    const gap = 4, pad = 10, cap = 300;
    const below = window.innerHeight - r.bottom - pad;
    const above = r.top - pad;
    if (below >= 180 || below >= above) {
      panel.style.top = `${r.bottom + gap}px`;
      panel.style.bottom = 'auto';
      panel.style.maxHeight = `${Math.min(cap, below)}px`;
    } else {
      panel.style.top = 'auto';
      panel.style.bottom = `${window.innerHeight - r.top + gap}px`;
      panel.style.maxHeight = `${Math.min(cap, above)}px`;
    }
  }
  const onDocClick = (ev) => { if (!wrap.contains(ev.target) && !panel.contains(ev.target)) close(); };
  // Close on page/inspector scroll (the fixed panel would otherwise detach from its button),
  // but NOT when the user scrolls inside the panel's own list — that's a capture-phase scroll
  // event whose target lives inside the panel, and closing it makes the list un-scrollable.
  const onReposition = (ev) => {
    if (ev && ev.type === 'scroll' && panel.contains(ev.target)) return;
    if (!panel.hidden) close();
  };
  function open() {
    document.querySelectorAll('.sel-panel').forEach(p => { if (p !== panel) p.hidden = true; });
    renderList(); search.value = '';
    document.body.appendChild(panel);   // portal out so nothing clips it
    panel.hidden = false; position();
    setTimeout(() => {
      document.addEventListener('click', onDocClick);
      window.addEventListener('resize', onReposition);
      window.addEventListener('scroll', onReposition, true);
      search.focus();
    }, 0);
  }
  function close() {
    panel.hidden = true;
    if (panel.parentNode === document.body) wrap.appendChild(panel);
    document.removeEventListener('click', onDocClick);
    window.removeEventListener('resize', onReposition);
    window.removeEventListener('scroll', onReposition, true);
  }
  search.addEventListener('input', () => renderList(search.value));
  // Enter commits the sole remaining match, else the custom row if there is one. Never on ≥2 matches.
  search.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    const pick = lastMatches.length === 1 ? lastMatches[0].id : lastMatches.length ? '' : lastCustom;
    if (!pick) return;
    const label = wrap.parentNode?.querySelector('.fld-lbl')?.textContent;
    close(); onChange(pick);
    // onChange re-renders the inspector (some twice, across an await), dropping focus with the old
    // trigger; refocus the rebuilt one once those microtask renders have settled.
    if (label) setTimeout(() => [...document.querySelectorAll('#insp-body .fld')]
      .find(f => f.querySelector('.fld-lbl')?.textContent === label)?.querySelector('.sel-btn')?.focus(), 0);
  });
  btn.addEventListener('click', () => { panel.hidden ? open() : close(); });

  wrap.append(btn, panel);
  return wrap;
}

// — Object section (contextual data pickers) —
function sectionObject(s) {
  const c = el('div', 'sec-body');
  const needs = META[s.section].needs;
  if (!connected) {
    const n = el('div', 'sec-note');
    n.textContent = 'Not connected: paste a GUID into any picker.';
    c.appendChild(n);
  }

  if (needs === 'worksheet') {
    c.appendChild(labeledSelect('Worksheet / Model', s.worksheetId, (discovered.worksheets || []),
      v => { setState({ worksheetId: v }); renderInspector(); render(); }, 'Used by Search, Spotter', !connected, true));
    if (s.section === 'search') {
      c.appendChild(textField('Pre-fill search query', s.searchTokenString, v => { setState({ searchTokenString: v }); render(); }, '[Sales Amount] [Region]'));
      c.appendChild(toggleField('Auto-execute search', s.executeSearch, v => { setState({ executeSearch: v }); render(); }));
    }
  }
  if (needs === 'liveboard' || needs === 'viz') {
    // Q3 — tag-based categorization. Tags come from metadata/search (metadata_header.tags);
    // pick one to narrow the liveboard list the way a host app's section navigation would.
    const allTags = [...new Set((discovered.liveboards || []).flatMap(lb => lb.tags || []))].sort();
    if (allTags.length) {
      c.appendChild(labeledSelect('Filter by tag', lbTagFilter,
        [{ id: '', name: 'All tags' }, ...allTags.map(t => ({ id: t, name: t }))],
        v => { lbTagFilter = v; renderInspector(); },
        'Tags read live from metadata/search. Server-side uses tag_identifiers.'));
    }
    // When Personal liveboards is on, hide the user's own copies (tagged with the scoping tag) from the
    // SOURCE picker so they can't be personalized again — but keep the currently-selected board visible.
    const plbTag = s.personalLb?.enabled ? (s.personalLb.tag || 'Personal') : '';
    const lbOptions = (discovered.liveboards || [])
      .filter(lb => !lbTagFilter || (lb.tags || []).includes(lbTagFilter))
      .filter(lb => !plbTag || lb.id === s.liveboardId || !(lb.tags || []).includes(plbTag))
      .filter(lb => lb.id === s.liveboardId || !(lb.tags || []).some(t => t.startsWith('pcopy:'))) // Personal-copy objects are not sources
      .map(lb => ({ id: lb.id, name: lb.tags?.length ? `${lb.name}  ·  ${lb.tags.join(', ')}` : lb.name }));
    c.appendChild(labeledSelect('Liveboard', s.liveboardId, lbOptions,
      async v => {
        setState({ liveboardId: v, vizId: '', answerId: '', cfbCols: [], cfbSelected: {}, cfbSort: {}, cfbOrder: {}, cfbMetric: {}, personalLb: { ...getState().personalLb, activeCopyId: '' } });
        cfbAllColumns = []; cfbValueCache = {}; cfbContents = []; cfbNumericCols = []; cfbDateCols = new Set(); cfbMetricCache = {}; cfbLoadedFor = ''; cfbCols = []; cfbSelected = {}; cfbSort = {}; cfbOrder = {}; cfbMetric = {};
        // Switch the embed IMMEDIATELY — a Liveboard embed only needs liveboardId. The viz list
        // (for the Visualization dropdown) and the Personal-liveboards strip are ancillary, so load
        // them in the background and repaint the inspector when they arrive, instead of blocking the
        // board switch on two REST round-trips (the "board doesn't update right away" lag).
        renderInspector();
        render();
        if (connected) await loadViz(v);   // credentialed POST: never at an unconfirmed/absent host (S10)
        await refreshPersonalCopies();
        renderInspector();
      }, '', !connected, true));
  }
  if (needs === 'viz') {
    // Lazy-load vizzes when the inspector renders with a pre-selected liveboard but a cold
    // cache — happens on page reload or when arriving via a shared link. Auto-load ONLY when
    // connected (same fence as the standalone-Answer auto-load below): discoverViz issues a
    // CREDENTIALED (`credentials:'include'`) POST, and renderInspector() runs at boot while a
    // shared-link host is still awaiting confirmation — so an unfenced call here contacts the
    // attacker's host with the user's cookies, zero clicks (S10 review).
    if (connected && s.liveboardId && vizCache[s.liveboardId] === undefined && !_vizLoading.has(s.liveboardId)) {
      loadViz(s.liveboardId).then(() => renderInspector());
    }
    const isLoading = _vizLoading.has(s.liveboardId);
    const vizzes = vizCache[s.liveboardId] || [];
    c.appendChild(labeledSelect('Visualization', s.vizId, vizzes,
      v => { setState({ vizId: v, answerId: '' }); renderInspector(); render(); },
      !s.liveboardId ? 'Pick a liveboard first' : isLoading ? 'Loading…' : '', !connected, true));
    // When discovery fails (CORS, auth, or no vizzes returned), show a GUID paste field
    // so users can still drive the embed without needing the REST call to succeed.
    if (s.liveboardId && !isLoading && vizzes.length === 0) {
      const note = el('div', 'sec-note');
      note.textContent = vizCache[s.liveboardId] === null
        ? 'Viz list unavailable (CORS or auth). Paste a viz GUID into the picker.'
        : 'No visualizations found. Paste a viz GUID into the picker.';
      c.appendChild(note);
    }
    // Edit Columns and Personal copy take a whole Liveboard, so they get no Answer picker.
    if (needs === 'viz') {
      // Standalone saved Answer — the OTHER thing the Single-Viz section can embed. A saved answer
      // cannot be embedded as a liveboard viz (SDK rule), so it renders via SearchEmbed({answerId,
      // hideSearchBar:true}) — see embed.js. Answers are top-level objects (like Liveboards), so we
      // list them all directly; picking one clears vizId (mutual exclusion — embed.js gives answerId
      // precedence). Auto-load ONLY when connected, so a shared #s= link can't trigger a credentialed
      // discovery POST at an unconfirmed host before the user clicks Connect (host-confirm invariant).
      c.appendChild(el('div', 'sec-note', 'Or embed a standalone saved Answer:')); // literal only (el 3rd arg = innerHTML)
      if (connected && answerList === undefined && !answersLoading) {
        loadAnswers().then(() => renderInspector());
      }
      const answers = answerList || [];
      c.appendChild(labeledSelect('Answer', s.answerId, answers,
        v => { setState({ answerId: v, vizId: '' }); renderInspector(); render(); },
        answersLoading ? 'Loading saved Answers…' : !connected ? 'Paste a GUID' : '', !connected, true));
      if (connected && !answersLoading && answers.length === 0) {
        const note = el('div', 'sec-note');
        note.textContent = answerList === null
          ? 'Answer list unavailable (CORS or auth). Paste an Answer GUID directly:'
          : 'No saved Answers found. Paste an Answer GUID directly:';
        c.appendChild(note);
        c.appendChild(textField('Answer GUID', s.answerId,
          v => { setState({ answerId: v.trim(), vizId: '' }); render(); },
          'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'));
      }
    }
  }
  if (needs === 'none') c.appendChild(el('div', 'sec-note', 'Full App needs no GUID — it embeds the whole ThoughtSpot experience.'));

  return accordion('Data object', '', c, true);
}

function loadViz(liveboardId) {
  if (!liveboardId || vizCache[liveboardId] !== undefined) return Promise.resolve();
  if (_vizLoading.has(liveboardId)) return _vizLoading.get(liveboardId); // join the in-flight load
  const p = (async () => {
    try {
      const r = await Discovery.discoverViz(getState().host, liveboardId);
      vizCache[liveboardId] = r.ok ? (r.visualizations || []) : null;
    } catch (_) {
      vizCache[liveboardId] = null; // a throw is a failed load (→ Retry), not an endless "Loading…"
    } finally {
      _vizLoading.delete(liveboardId);
    }
  })();
  _vizLoading.set(liveboardId, p);
  return p;
}

/** Clear a poisoned (null) cache entry and try again — loadViz() only ever fetches once per id. */
function retryLoadViz(liveboardId) {
  delete vizCache[liveboardId];
  loadViz(liveboardId).then(() => renderInspector());
}

// All standalone saved Answers on the instance. Flat session cache: undefined = not loaded,
// null = failed (UI shows a GUID-paste fallback), array = loaded. Deduped by answersLoading.
async function loadAnswers() {
  if (answerList !== undefined || answersLoading) return;
  answersLoading = true;
  const host = getState().host; // fence: a mid-flight host switch must not commit a stale result
  try {
    const r = await Discovery.discoverAnswers(host);
    if (getState().host !== host) return; // host changed while in flight — drop this stale response
    answerList = r.ok ? (r.answers || []) : null;
  } finally {
    if (getState().host === host) answersLoading = false; // only OUR fetch owns the flag for this host
  }
}

// Read-only + Edit Columns: the signed-in user's GUID (the prefs key and the copy's author), read per host.
// Only a success is cached, so a failed lookup (no bearer yet) is retried by the next caller; null = unknown.
async function ccEnsureUser(host) {
  if (!ccUsers.get(host)) {
    const ep = ccSeq;
    const u = await Discovery.getCurrentUser(host);
    if (ep !== ccSeq || getState().host !== host) return null; // a reconnect/host switch: this answer is stale
    if (u.ok && GUID_RE.test(u.userId)) { ccUsers.set(host, { id: u.userId, name: u.displayName || u.userName }); ccUserErrs.delete(host); }
    else ccUserErrs.set(host, u.ok ? 'the session user has no GUID' : u.error);
  }
  return ccUsers.get(host) || null;
}
// Since S58 connect() mints and sets the discovery bearer itself, so a trusted-auth REST error usually has
// another cause. Only when that mint failed (no bearer) point at the claims panel; '' otherwise.
const bearerHint = () => /^TrustedAuth/.test(getState().authType) && !Discovery.hasBearerToken()
  ? ' No ThoughtSpot bearer yet? Use “Mint & apply to embed” in the Token claims panel, then retry.' : '';
// One in-flight promise per key: concurrent callers (a render and a click) share the read.
function ccDedupe(key, fn) {
  if (!ccInflight.has(key)) { const p = fn().finally(() => { if (ccInflight.get(key) === p) ccInflight.delete(key); }); ccInflight.set(key, p); }
  return ccInflight.get(key);
}
// The Liveboard TML (one export, cached) — the source of both the table-tile list and each tile's query.
// Cached only if the session epoch and host still match: a stale export never lands in the new session's cache.
async function ccReadTml(host, liveboardId) {
  const k = `${host}|${liveboardId}`, ep = ccSeq;
  if (ccTmls.has(k)) return ccTmls.get(k);
  const r = await Discovery.exportLiveboardTml(host, liveboardId);
  if (!r.ok) return { ok: false, error: `Couldn’t read the Liveboard TML (${r.error}). Check CORS (${location.origin}) and that this user can export the Liveboard.${bearerHint()}` };
  if (ep === ccSeq && getState().host === host) ccTmls.set(k, r);
  return r;
}
// Read the Liveboard's table tiles (display_mode TABLE_MODE) — the tiles the Table view can show.
function ccLoadLiveboard(host, liveboardId) {
  const key = `${host}|${liveboardId}`;
  if (ccLbs.has(key)) return Promise.resolve();
  return ccDedupe(`lb|${key}`, async () => {
    const ep = ccSeq, stale = () => ep !== ccSeq || getState().host !== host;
    try {
      await ccEnsureUser(host);
      if (stale()) return; // a host switch here would send the old host's export with the new host's bearer
      const r = await ccReadTml(host, liveboardId);
      if (stale()) return;
      ccLbs.set(key, r.ok ? { ok: true, name: String(r.liveboard?.name || ''), vizs: tableVizsFromTml(r.liveboard) } : r);
    } catch (e) {
      if (!stale()) ccLbs.set(key, { ok: false, error: `Couldn’t read the Liveboard: ${e.message}` });
    }
    const s = getState();
    if (!stale() && !pendingHostConfirm && s.section === 'custom-columns' && ccLbKey(s) === key) { renderInspector(); render(); }
  });
}
// Read one tile (its query + model, then the model's column kinds) and cache the result, errors included.
// Fenced like connect(): a new session or a host switch drops this read's writes. Only called while
// connected, so never at an unconfirmed host.
function ccLoadTile(host, liveboardId, vizId) {
  const key = `${host}|${liveboardId}|${vizId}`;
  if (ccTiles.has(key)) return Promise.resolve();
  return ccDedupe(key, async () => {
    const ep = ccSeq, stale = () => ep !== ccSeq || getState().host !== host;
    try {
      await ccEnsureUser(host);
      if (stale()) return;
      let tile;
      const r = await ccReadTml(host, liveboardId);
      if (stale()) return;
      if (!r.ok) tile = r;
      else {
        const f = findTileViz(r.liveboard, vizId);
        if (f.ok) {
          const k = await Discovery.modelColumnKinds(host, f.modelId);
          if (stale()) return;
          tile = tileFromTml(r.liveboard, vizId, k.ok ? k.kinds : new Map()); // no kinds → hinted in the dialog
        } else tile = f;
      }
      ccTiles.set(key, tile);
    } catch (e) {
      if (!stale()) ccTiles.set(key, { ok: false, error: `Couldn’t read the tile: ${e.message}` });
    }
    const s = getState();
    if (!stale() && !pendingHostConfirm && s.section === 'custom-columns' && ccTileKey(s, ccPick(s)?.vizId) === key) { renderInspector(); render(); }
  });
}
// Refocus only when focus is lost (body/null/removed) or still on the trigger `was` (or its repainted twin, same
// data-focus-key): never steal it from an input the user moved to while the async work ran.
const focusIfLost = (get, was = null) => {
  const a = document.activeElement;
  if (!a || a === document.body || !a.isConnected || (was && (a === was || (a.dataset?.focusKey && a.dataset.focusKey === was.dataset?.focusKey)))) get()?.focus();
};
// Show another table tile in the Table view. state.vizId carries it, so a shared link reproduces it.
function ccSwitchTile(vizId) {
  if (ccPick(getState())?.vizId === vizId) return;
  setState({ vizId });
  renderInspector(); render();
}
// The payload's user is the one actually signed into the iframe, so it wins over the REST lookup.
function ccNoteUser(payload) {
  const s = getState(), guid = userGuidFromPayload(payload);
  if (!guid || guid === ccUsers.get(s.host)?.id) return false;
  const n = payload.data.embedAnswerData.user.userName;
  ccUsers.set(s.host, { id: guid, name: typeof n === 'string' ? n.slice(0, 256) : '' });
  ccUserErrs.delete(s.host); // the payload user is authoritative; a retry must not discard it
  return true;
}

// — Read-only + Edit Columns: the table tiles, this user's saved Table views (all TS text via textContent) —
function sectionColumnPrefs(s) {
  const c = el('div', 'sec-body');
  const notes = [
    'Opens straight on a Liveboard table tile as a native, read-only Table view. Its one “Edit Columns” button lets the user hide, show and reorder columns; the choice is stored in YOUR database (here: localStorage in this browser, keyed by host, user and tile) and applied the next time that user opens the table.',
    'With no saved choice the table shows all of the tile’s columns. Edit Columns, then Apply, saves the choice and reloads the table.',
    'The tile inside the Liveboard itself keeps its original columns: ThoughtSpot can’t vary a Liveboard tile per user, so this view shows the tile’s query instead.',
    'The Table view re-runs the tile’s saved query on its model. Liveboard filters do NOT carry over, so the numbers can differ from the tile on the Liveboard when filters are applied.',
    'The visible-actions allowlist hides every other button in the UI. It is not a security boundary: secure the data with sharing and row-level security.',
  ];
  notes.forEach(t => { const n = el('div', 'sec-note'); n.textContent = t; c.appendChild(n); });
  const lb = ccLbs.get(ccLbKey(s));
  const status = el('div', 'sec-note');
  if (!s.liveboardId) status.textContent = 'Pick a Liveboard above.';
  else if (!lb) status.textContent = connected ? 'Reading the Liveboard…' : 'Connect to read the Liveboard’s table tiles.';
  else if (!lb.ok) status.textContent = lb.error;
  else status.textContent = lb.vizs.length ? `${lb.vizs.length} table tile${lb.vizs.length === 1 ? '' : 's'} in this Liveboard.` : 'This Liveboard has no table tiles, so there is no Table view to show.';
  c.appendChild(status);
  const u = ccUsers.get(s.host);
  const who = el('div', 'sec-note');
  if (u) who.textContent = `Saving for: ${u.name || u.id}`;
  else if (ccUserErrs.has(s.host)) who.textContent = `Saving for: unknown user (shared by everyone on this browser). Couldn’t read the signed-in user (${ccUserErrs.get(s.host)}).${bearerHint()}`;
  if (who.textContent) c.appendChild(who);
  // More than one table tile: switch which one the Table view shows (state.vizId, so a link keeps it).
  if (lb?.ok && lb.vizs.length > 1) {
    const cur = ccPick(s)?.vizId;
    const head = el('div', 'sec-note'); head.textContent = 'Table tiles:';
    c.appendChild(head);
    for (const v of lb.vizs) {
      const b = el('button', 'sec-apply' + (v.vizId === cur ? '' : ' ghost')); b.type = 'button';
      b.textContent = v.vizId === cur ? `✓ ${v.name}` : v.name; // TS-derived name: textContent
      b.setAttribute('aria-pressed', String(v.vizId === cur)); b.dataset.focusKey = `cc-tile:${v.vizId}`;
      b.addEventListener('click', () => ccSwitchTile(v.vizId));
      c.appendChild(b);
    }
  }
  // This user's saved Table views for this Liveboard.
  if (lb?.ok) {
    const names = new Map(lb.vizs.map(v => [v.vizId, v.name]));
    const saved = listColPrefs(`${s.host}|${ccUsers.get(s.host)?.id || 'anon'}|`).filter(p => names.has(p.vizId));
    const head = el('div', 'sec-note'); head.textContent = saved.length ? 'Your saved Table views:' : 'No saved Table views yet: click Edit Columns on the table.';
    c.appendChild(head);
    for (const p of saved) {
      const row = el('div', 'cc-actions'), nm = names.get(p.vizId);
      const lbl = el('span', 'sec-note'); lbl.textContent = `${nm} · ${p.hidden} hidden`;
      const open = el('button', 'sec-apply'); open.type = 'button'; open.textContent = 'Open'; open.dataset.ccOpen = '1';
      open.dataset.focusKey = `cc-open:${p.vizId}`; open.setAttribute('aria-label', `Open Table view: ${nm}`);
      open.addEventListener('click', () => ccSwitchTile(p.vizId));
      const reset = el('button', 'sec-apply ghost'); reset.type = 'button'; reset.textContent = 'Reset';
      reset.dataset.focusKey = `cc-reset:${p.vizId}`; reset.setAttribute('aria-label', `Reset saved columns: ${nm}`);
      reset.addEventListener('click', () => {
        const g = getState();
        writeColPrefs(ccPrefKey(g, p.vizId), null);
        logEvent('Columns', `Reset ${nm} to the tile’s default layout`);
        renderInspector();
        if (ccPick(g)?.vizId === p.vizId) render();
      });
      row.append(lbl, open, reset);
      c.appendChild(row);
    }
  }
  const row = el('div', 'cc-actions');
  const reload = el('button', 'sec-apply ghost'); reload.type = 'button'; reload.textContent = 'Reload Liveboard';
  reload.disabled = !connected; reload.dataset.focusKey = 'cc-reload';
  reload.addEventListener('click', () => {
    const g = getState(), k = ccLbKey(g);
    ccLbs.delete(k); ccTmls.delete(k); // a failed user lookup is never cached, so the next read retries; a payload user is kept
    for (const key of [...ccTiles.keys()]) if (key.startsWith(k + '|')) ccTiles.delete(key);
    renderInspector(); render();
  });
  row.appendChild(reload);
  c.appendChild(row);
  return accordion('Edit Columns', '', c, true);
}

// — Personal copy: FIND the user's copy over REST automatically, CREATE it only on a click —
// Resolves after the result is stored and the view repainted. `create` = the user clicked; `exclude` = ids the
// search index may still list after a delete. One run per host|source; a create waits for a find in flight.
// A create JOINS an in-flight create (double-click = one copy); it waits out an in-flight find, then joins/starts one.
function pcEnsure(create = false, exclude = []) {
  const s = getState(), key = `${s.host}|${s.liveboardId}`, cur = pcInflight.get(key);
  if (cur && (!create || cur.create)) return cur.p;
  if (cur) return cur.p.then(() => pcEnsure(true, exclude));
  const e = { create };
  e.p = pcRun(s.host, s.liveboardId, create, exclude).finally(() => { if (pcInflight.get(key) === e) pcInflight.delete(key); pcBusyUi(); renderInspector(); });
  pcInflight.set(key, e);
  return e.p;
}
// Busy state: the create/reset buttons (overlay + inspector) are disabled and read "Creating…" while it runs.
let pcResetting = false;
const pcCreating = () => !!pcInflight.get(`${getState().host}|${getState().liveboardId}`)?.create;
function pcBusyUi() {
  const b = $('#state-overlay [data-act="pc-create"]');
  if (b) { const busy = pcCreating(); b.disabled = !connected || busy; b.textContent = busy ? 'Creating…' : 'Create my copy'; }
}
// Fenced on the SESSION only (epoch + host): a copy created while the user looked elsewhere is still recorded
// under its own key, so coming back shows it instead of "no copy" (and a second create can't duplicate it).
async function pcRun(host, sourceId, create, exclude) {
  const ep = ccSeq, gen = Discovery.bearerGeneration(); // the bearer can swap on the SAME host (Token claims → apply)
  const stale = () => ep !== ccSeq || getState().host !== host || Discovery.bearerGeneration() !== gen;
  let res, k = pcCacheKey(host, '', sourceId);
  try {
    const u = await ccEnsureUser(host);
    if (stale()) return;
    k = pcCacheKey(host, u?.id || '', sourceId);
    if (!u) res = { error: `Couldn’t resolve the signed-in user (${ccUserErrs.get(host) || 'GET /auth/session/user'}), so there is no one to own the copy.${bearerHint()}` };
    else if (!GUID_RE.test(sourceId)) res = { error: 'Pick a Liveboard (a valid GUID) first.' };
    else {
      const name = discovered.liveboards.find(lb => lb.id === sourceId)?.name || ccLbs.get(`${host}|${sourceId}`)?.name || 'Liveboard';
      logEvent('Personal copy', `${create ? 'Creating' : 'Looking for'} ${u.name || u.id}’s copy of ${sourceId}`);
      const r = await findOrCreateCopy(host, u, sourceId, name, { create, exclude, stale });
      if (r.stale) logEvent('Personal copy', `✗ ${r.error}`); // logged even though the result is dropped
      if (stale()) return;
      res = r.ok ? r : { error: r.error };
      if (r.none) logEvent('Personal copy', 'none found; waiting for “Create my copy”');
      else if (r.ok) logEvent('Personal copy', `${r.created ? '✓ created' : 'found'} ${r.id}${r.extra ? ` (⚠ ${r.extra} duplicate${r.extra === 1 ? '' : 's'})` : ''}`);
      else logEvent('Personal copy', `✗ ${r.error}`);
    }
  } catch (e) { res = { error: `Personal copy failed: ${e.message}` }; }
  if (stale()) return;
  pcCopies.set(k, res);
  const g = getState();
  if (g.liveboardId === sourceId && g.section === 'personal-copy') { renderInspector(); render(); }
}
async function pcCreate() {
  if (pcCreating()) return;
  const was = document.activeElement, p = pcEnsure(true);
  pcBusyUi(); renderInspector();
  await p;
  focusIfLost(ccFocusTarget, was); // the overlay button is gone
}
async function pcReset() {
  const s = getState(), k = pcKey(s), c = pcCopies.get(k), u = ccUsers.get(s.host), ep = ccSeq, gen = Discovery.bearerGeneration();
  if (!c?.id || !u || pcResetting) return;
  if (c.id === s.liveboardId) { toast('Refusing to delete the source Liveboard.', 'error'); return; }
  const was = document.activeElement;
  pcResetting = true; renderInspector();
  const done = showBusy('Deleting your copy…');
  const r = await deleteUserCopy(s.host, u, s.liveboardId, c.id);
  if (!r.ok) { pcResetting = false; renderInspector(); done(); toast(`Delete failed: ${r.error}`, 'error'); logEvent('Personal copy', `✗ delete: ${r.error}`); return; }
  logEvent('Personal copy', `Deleted ${c.id}; a fresh copy of the original follows`);
  pcCopies.delete(k); // the captured state's key, not getState(): the user may have moved on during the await
  const g = getState();
  const same = g.host === s.host && g.liveboardId === s.liveboardId && g.section === 'personal-copy'
    && ep === ccSeq && Discovery.bearerGeneration() === gen; // no recreate as a different session or identity
  // The Reset click is the explicit create. Started first so the render below joins it instead of finding
  // (and, with a lagging search index, re-finding the deleted copy).
  const again = same ? pcEnsure(true, [c.id]) : null;
  done('✓ Reset to the original', 'success');
  pcResetting = false;
  renderInspector(); render();
  if (again) { await again; focusIfLost(ccFocusTarget, was); }
}
let pcArmTimer = null;
function sectionPersonalCopy(s) {
  const c = el('div', 'sec-body');
  const u = ccUsers.get(s.host), cp = pcCopies.get(pcKey(s));
  const line = (t) => { const n = el('div', 'sec-note'); n.textContent = t; c.appendChild(n); return n; };
  line('Each user gets one editable copy of this Liveboard, found automatically and created only when you click “Create my copy”. It is embedded with only Edit and Save: on a tile, ⋯ → Edit, untick the columns to hide, Go, then Save. On their next visit their copy loads.');
  line('Hiding and showing columns works. Reordering columns is not available in ThoughtSpot’s tile editor on this route (a header drag and a search-token drag were both tried; neither reorders).');
  line(u ? `Owner: ${u.name || u.id}` : (connected ? 'Owner: reading the signed-in user…' : 'Connect to find the owner.'));
  if (cp?.id) {
    line(`Copy: ${cp.title}`);
    line(`GUID: ${cp.id}${cp.created ? ' (created just now)' : ''}`);
    if (cp.extra) line(`⚠ ${cp.extra} duplicate cop${cp.extra === 1 ? 'y' : 'ies'} found for this user (a find-then-create race). This one is used; delete the others.`);
  } else if (cp?.none) line('You don’t have a personal copy of this Liveboard yet. Nothing is created until you click “Create my copy”.');
  else if (cp?.error) line(cp.error);
  const row = el('div', 'cc-actions');
  if (cp?.none) {
    const mk = el('button', 'sec-apply'); mk.type = 'button'; const busy = pcCreating(); mk.textContent = busy ? 'Creating…' : 'Create my copy'; mk.disabled = !connected || busy;
    mk.dataset.focusKey = 'pc-create'; mk.setAttribute('aria-label', 'Create my copy of this Liveboard');
    mk.addEventListener('click', pcCreate);
    row.appendChild(mk);
  }
  const armed = !!cp?.id && pcArmed === cp.id;
  const reset = el('button', 'sec-apply ghost'); reset.type = 'button'; reset.textContent = armed ? 'Click again to delete and recreate' : 'Reset to original';
  reset.disabled = !cp?.id || pcResetting || pcCreating(); reset.dataset.focusKey = 'pc-reset';
  reset.setAttribute('aria-label', armed ? 'Confirm: delete my copy and create a fresh one from the original' : 'Reset to original: discards my edits and creates a fresh copy');
  reset.addEventListener('click', () => {
    const id = pcCopies.get(pcKey(getState()))?.id;
    if (!id) return;
    if (pcArmed !== id) { pcArmed = id; clearTimeout(pcArmTimer); pcArmTimer = setTimeout(() => { pcArmed = ''; renderInspector(); }, 4000); renderInspector(); return; }
    pcArmed = ''; clearTimeout(pcArmTimer); pcReset();
  });
  const reload = el('button', 'sec-apply ghost'); reload.type = 'button'; reload.textContent = 'Look up again'; reload.disabled = !connected;
  reload.dataset.focusKey = 'pc-lookup'; reload.setAttribute('aria-label', 'Look up my copy again');
  reload.addEventListener('click', () => {
    const g = getState(); // re-read the user too: a failed lookup (no bearer yet) can recover
    pcCopies.delete(pcKey(g)); // a failed user lookup is retried by pcRun; a payload user is kept
    renderInspector(); render();
  });
  row.append(reset, reload);
  c.appendChild(row);
  line('“Reset to original” discards your edits: it deletes your copy and creates a fresh one from the source.');
  line('Trade-offs of this option (the read-only option avoids all of them):');
  for (const t of [
    'Users need create and edit rights, and sharing on the source (copyobject needs view access).',
    'One ThoughtSpot object per user: the objects pile up.',
    'Changes to the source Liveboard do not reach existing copies (use Reset to original).',
    'Copies are private to their author, but admins can see them.',
    'The Edit/Save allowlist is UI, not a security boundary.',
    'Finding-then-creating is not atomic: two tabs clicking Create at once can create two copies.',
  ]) { const li = el('div', 'sec-note'); li.textContent = '• ' + t; c.appendChild(li); }
  return accordion('Personal copy', '', c, true);
}

function textField(label, value, onChange, placeholder) {
  const f = el('div', 'fld');
  f.appendChild(el('label', 'fld-lbl', label));
  const i = el('input', 'inp'); i.type = 'text'; i.value = value || ''; i.placeholder = placeholder || '';
  i.addEventListener('change', () => onChange(i.value.trim()));
  f.appendChild(i);
  return f;
}
// Small native <select> for short enum choices (lighter than the searchable customSelect).
function enumSelect(label, value, opts, onChange, hint) {
  const f = el('div', 'fld');
  if (hint) f.title = hint;
  f.appendChild(el('label', 'fld-lbl', label));
  const sel = el('select', 'inp');
  sel.innerHTML = opts.map(o => `<option value="${o.value}"${o.value === value ? ' selected' : ''}>${o.label}</option>`).join('');
  sel.addEventListener('change', () => onChange(sel.value));
  f.appendChild(sel);
  return f;
}
function toggleField(label, value, onChange, hint) {
  const f = el('label', 'tgl');
  if (hint) f.title = hint;
  f.innerHTML = `<span>${label}</span>`;
  const i = el('input'); i.type = 'checkbox'; i.checked = !!value;
  const slider = el('span', 'tgl-slider');
  i.addEventListener('change', () => onChange(i.checked));
  f.append(i, slider);
  return f;
}

// "Truncate tables" toggle shared by the inspector and the Customize Export dialog. Meaningful for
// every PDF scope: whole-Liveboard + OFF is sent as every viz id (see performReportExport).
function truncateToggle(value, onChange, specific) {
  const w = el('div', 'tgl-wrap');
  const h = el('div', 'fld-hint');
  h.textContent = specific ? 'Off: every row and column of the selected visualization(s).'
    : 'Off: every row, each visualization on its own page. On: Liveboard layout; long tables may be cut.';
  w.append(toggleField('Truncate tables', value, onChange), h);
  return w;
}
// Whole-Liveboard PDF with Truncate tables OFF: REST needs every viz id listed to honour it.
function wholePdfAllRows(s, eo) {
  return (eo.format || 'PDF').toUpperCase() === 'PDF' && !eo.truncateTable && eo.scope !== 'specific' && !exportVizIds(s, eo).length;
}
// Viz ids a REST export is scoped to: the dialog's picks, else the Single-Viz section's selected viz.
function exportVizIds(s, eo) {
  if (eo.scope === 'all') return [];                 // dialog: explicit whole-Liveboard
  if (eo.scope === 'specific') return eo.vizIds || []; // dialog: explicit picks (may be empty → Export disabled)
  return s.section === 'viz' && s.vizId ? [s.vizId] : [];
}

// Compact guide: a short always-visible line + an ⓘ toggle that reveals the full help text.
// Keeps dense sections (e.g. Custom styles) scannable while every guide stays one click away.
// Native <details> — accessible, keyboard-friendly, no JS wiring. Both args are static,
// developer-authored strings (may carry intentional &lt;…&gt; entities), so innerHTML is safe.
function infoHint(brief, full) {
  const d = el('details', 'fld-info');
  const sum = el('summary', 'fld-info-sum');
  sum.innerHTML = `<span class="fld-info-brief">${brief}</span><span class="fld-info-i" aria-label="More info" title="More info">i</span>`;
  d.append(sum, el('div', 'fld-info-body', full));
  return d;
}

// — Display flags —
function sectionDisplay(s) {
  const c = el('div', 'sec-body');
  const flags = s.flags[s.section] || {};
  let active = 0;
  DISPLAY[s.section].forEach(([key, label, def, opts]) => {
    const cur = key in flags ? flags[key] : def;
    if (key in flags && flags[key] !== def) active++;
    const hint = HINTS[key];
    if (opts) {
      const sel = el('div', 'fld');
      if (hint) sel.title = hint;
      sel.appendChild(el('label', 'fld-lbl', label));
      const dd = el('select', 'inp');
      dd.innerHTML = opts.map(o => `<option${o === cur ? ' selected' : ''}>${o}</option>`).join('');
      dd.addEventListener('change', () => setFlag(key, dd.value, def));
      sel.appendChild(dd);
      c.appendChild(sel);
    } else {
      c.appendChild(toggleField(label, cur, v => setFlag(key, v, def), hint));
    }
  });
  // Spotter: the chat-interface / history / stop-generation / limitations flags only surface a
  // feature the CLUSTER already allows — the Spotter experience (2 / 3) must be enabled instance-side.
  if (s.section === 'spotter' || s.section === 'spotter-audience') {
    c.appendChild(el('div', 'sec-note', 'The Spotter 3 chat interface, chat-history sidebar, stop-generation and limitations options only take effect when the matching Spotter experience is enabled on your ThoughtSpot cluster — the SDK flag surfaces the feature, the instance must already allow it.'));
  }
  if ((s.flags[s.section] || {}).spotterExperienceVersion) {
    c.appendChild(el('div', 'sec-note', 'New Spotter experience (26.11): needs an admin to enable it under <strong>Admin › ThoughtSpot AI › Choose Spotter 3 Liveboard experience › Liveboard side panel (New)</strong>, otherwise the embed silently shows the standard view. In this experience the chat-history sidebar and conversation-sharing settings have no effect.'));
  }
  // "Show shared-with users" — the strip of viewer avatars in the Liveboard header: the people the
  // board is shared with / who have viewed it (ThoughtSpot's "recently visited / social proof"
  // users). This is the LiveboardUsers action (lives in hiddenActions), so the toggle controls
  // hide/show and stays in sync with the LiveboardUsers row in Modify actions + the generated code.
  // IMPORTANT: that strip ONLY renders in the compact header (isLiveboardCompactHeaderEnabled) — the
  // default Masterpieces header never paints it. So when the action is visible but the compact
  // header is off, we surface a one-click prompt to enable it, otherwise the toggle looks inert.
  if (['liveboard', 'liveboard-custom', 'ai-highlights'].includes(s.section)) {
    const usersHidden = s.hiddenActions.includes('LiveboardUsers');
    const compactOn = flags.isLiveboardCompactHeaderEnabled === true;
    if (usersHidden) active++;
    c.appendChild(toggleField('Show shared-with users', !usersHidden,
      v => toggleAction('hiddenActions', 'LiveboardUsers', !v),
      'The viewer/shared-with avatars in the Liveboard header (ThoughtSpot’s “recently visited / social proof” users). Off hides the LiveboardUsers action. Note: this strip only renders in the compact header, and only when the board actually has viewer data and the feature is enabled on your cluster.'));
    if (!usersHidden && !compactOn) {
      c.appendChild(el('div', 'sec-note', 'These avatars only render in the compact header — the default header never shows them. Enable it to see them:'));
      const cbtn = el('button', 'sec-add', '→ Enable compact header');
      cbtn.addEventListener('click', () => { setFlag('isLiveboardCompactHeaderEnabled', true, false); renderInspector(); });
      c.appendChild(cbtn);
    }
  }
  // App-injected "Date" PRIMARY button (not a native embed flag): enable/disable + target column.
  // Toggling re-renders so the SDK picks up the added/removed customAction at init.
  if (['liveboard', 'liveboard-custom', 'viz', 'ai-highlights'].includes(s.section)) {
    const db = s.dateBtn || { enabled: false, column: 'Order Date' };
    if (db.enabled) active++;
    c.appendChild(el('div', 'sub-lbl', 'Date filter button'));
    c.appendChild(toggleField('Show “Date” primary button', db.enabled, v => {
      setState({ dateBtn: { ...getState().dateBtn, enabled: v } });
      render();
    }, 'Adds a Primary button on the liveboard toolbar. Clicking it opens a Today / On-a-specific-date chooser and applies a runtime filter — sidestepping the native date dialog and its Between/Yesterday default. Off by default.'));
    if (db.enabled) {
      c.appendChild(textField('Filter column', db.column, v => {
        setState({ dateBtn: { ...getState().dateBtn, column: v || 'Order Date' } });
      }, 'Order Date'));
      c.appendChild(enumSelect('Apply via', db.applyVia || 'runtime', [
        { value: 'runtime', label: 'Runtime filter (invisible, ANDs)' },
        { value: 'liveboard', label: 'Liveboard filter (updates visible chip)' },
      ], v => { setState({ dateBtn: { ...getState().dateBtn, applyVia: v } }); },
        'Runtime = HostEvent.UpdateRuntimeFilters: an invisible layer that ANDs with the board’s own filters (never shows in the filter bar). Liveboard = HostEvent.UpdateFilters: changes the value of a date filter the board already has (moves the visible chip). Use Liveboard when you want the board’s date filter to actually update.'));
    }
  }
  // "Display by" PRIMARY button — switches a table/tab/parameter from a host-side picker.
  if (['liveboard', 'liveboard-custom', 'ai-highlights'].includes(s.section)) {
    if (s.displayBy?.enabled) active++;
    displayByUi(c, s);
  }
  // Personal liveboards — per-user editable copies shown as a tab strip above the board.
  if (PLB_SECTIONS.includes(s.section)) {
    const plb = s.personalLb || { enabled: false, tag: 'Personal' };
    if (plb.enabled) active++;
    c.appendChild(el('div', 'sub-lbl', 'Personal liveboards'));
    c.appendChild(toggleField('Enable personal copies (tab strip)', plb.enabled, v => {
      setState({ personalLb: { ...getState().personalLb, enabled: v, activeCopyId: '' } });
      renderInspector();
      render();
      if (v) refreshPersonalCopies();
    }, 'Adds a tab strip above the board: Standard | your copies | ＋ Personalize. Each “Personalize” makes a full, editable, user-owned clone (POST metadata/copyobject, 10.3.0.cl+), tagged so it’s re-discovered per user + per board. For saved filter/sort VIEWS instead of editable copies, the native Action.PersonalizedViewsDropdown is simpler.'));
    if (plb.enabled) {
      c.appendChild(textField('Scoping tag', plb.tag, v => {
        setState({ personalLb: { ...getState().personalLb, tag: v || 'Personal' } });
      }, 'Personal'));
    }
  }
  return accordion('Display options', active, c);
}
function setFlag(key, value, def) {
  const s = getState();
  const flags = { ...(s.flags[s.section] || {}) };
  if (value === def) delete flags[key]; else flags[key] = value;
  setState({ flags: { ...s.flags, [s.section]: flags } });
  render();
}

// — Modify actions —
function sectionActions(s) {
  const c = el('div', 'sec-body');
  const list = ACTIONS[s.section] || VIZ_DOWNLOAD_ACTIONS;
  const isLb = ['liveboard', 'liveboard-custom', 'ai-highlights'].includes(s.section);
  if (isLb) {
    const note = el('div', 'sec-note',
      'To disable export on the Answers <em>inside</em> the board but keep the whole-board export, hide the <strong>viz-level</strong> download actions (Download / DownloadAsPdf / DownloadAsCsv / DownloadAsXlsx) and leave <strong>DownloadLiveboard</strong> visible. Hover a row for its scope.');
    note.style.marginBottom = '10px';
    c.appendChild(note);
  }
  const tbl = el('div', 'act-tbl');
  tbl.appendChild(el('div', 'act-hdr', '<span>Action</span><span>Hide</span><span>Disable</span>'));
  // Grouped sections (SearchEmbed) get a heading per surface; others render as one flat list.
  const groups = ACTION_GROUPS[s.section] || [[null, list]];
  groups.forEach(([label, names]) => {
    const known = names.filter(a => Action[a]); // a name the loaded SDK lacks would be silently dropped
    if (!known.length) return;
    if (label) tbl.appendChild(el('div', 'act-group', label));
    known.forEach(addRow);
  });
  if (ACTION_GROUPS[s.section]) {
    // Long grouped list: a filter box narrows rows by name or hint (headings with no match hide too).
    const q = el('input', 'act-filter'); q.type = 'search'; q.placeholder = 'Filter actions…';
    q.setAttribute('aria-label', 'Filter actions');
    q.addEventListener('input', () => {
      const needle = q.value.trim().toLowerCase();
      let heading = null, shown = 0;
      const flush = () => { if (heading) heading.hidden = shown === 0; };
      [...tbl.children].forEach(n => {
        if (n.classList.contains('act-group')) { flush(); heading = n; shown = 0; return; }
        if (!n.classList.contains('act-row')) return;
        const hit = !needle || `${n.dataset.action} ${n.title}`.toLowerCase().includes(needle);
        n.hidden = !hit; if (hit) shown++;
      });
      flush();
    });
    c.appendChild(q);
  }
  function addRow(a) {
    const row = el('div', 'act-row');
    if (ACTION_HINTS[a]) row.title = ACTION_HINTS[a];
    row.appendChild(el('span', 'act-name', a));
    const hide = el('input', 'act-hide'); hide.type = 'checkbox'; hide.checked = s.hiddenActions.includes(a);
    const dis = el('input', 'act-disable'); dis.type = 'checkbox'; dis.checked = s.disabledActions.includes(a);
    hide.addEventListener('change', () => toggleAction('hiddenActions', a, hide.checked));
    dis.addEventListener('change', () => toggleAction('disabledActions', a, dis.checked));
    row.dataset.action = a;
    row.append(hide, dis);
    tbl.appendChild(row);
  }
  c.appendChild(tbl);
  if (s.section === 'search') {
    c.appendChild(el('div', 'sec-note', 'No Action exists for <strong>Input Table</strong> in the data panel’s “+ Add” menu: hide it with a CSS rule in Custom styles, or hide the whole button with <strong>AddDataPanelObjects</strong>.'));
  }
  // Single global tooltip the SDK shows on hover over ANY disabled (greyed-out) action.
  c.appendChild(textField('Disabled-action reason', s.disabledActionReason,
    v => { setState({ disabledActionReason: v }); render(); },
    'e.g. This is a premium service. Please contact xxx for further details.'));
  c.appendChild(el('div', 'sec-note', 'Optional hover tooltip shown on every <strong>disabled</strong> (greyed-out) action — one message applies to all of them. It has no effect on hidden actions or when nothing is disabled.'));
  return accordion('Modify actions', s.hiddenActions.length + s.disabledActions.length, c);
}
function toggleAction(key, name, on) {
  const s = getState();
  const arr = new Set(s[key]);
  on ? arr.add(name) : arr.delete(name);
  setState({ [key]: [...arr] });
  render();
}

// The effective hidden-action keys: the user's picks, plus the native Download actions when
// "Hide native Download" is on (so users can only export via the custom button below).
function hiddenActionKeys(s) {
  const keys = [...s.hiddenActions];
  const lbish = ['liveboard', 'liveboard-custom', 'viz', 'ai-highlights'].includes(s.section);
  if (lbish && s.exportOpts?.hideNativeDownload) {
    for (const k of ['DownloadLiveboard', 'DownloadAsPdf', 'Download']) {
      if (!keys.includes(k)) keys.push(k);
    }
  }
  return keys;
}

// The custom actions passed to the embed: the user's, plus a synthetic "Export" menu action
// (id '__export') when enabled, which the EmbedEvent.CustomAction dispatcher routes to runExport().
function buildEmbedCustomActions(s) {
  if (s.section === 'personal-copy') return [];
  // Audience builder carries exactly one action: a PRIMARY button on every Spotter answer (verified
  // live: it renders in the answer header, next to the table/chart toggle).
  if (s.section === 'spotter-audience') return [{ id: AUD_ACTION_ID, name: 'Create audience', position: CustomActionsPosition.PRIMARY, target: CustomActionTarget.ANSWER }];
  // Edit Columns carries exactly one action: an ANSWER button on the Table view.
  if (s.section === 'custom-columns') return [{ id: COLS_ACTION_ID, name: 'Edit Columns', position: CustomActionsPosition.PRIMARY, target: CustomActionTarget.ANSWER }];
  const actions = s.customActions.map(a => ({
    id: a.id,
    name: a.label,                                            // SDK 1.43+ reads "name", not "label"
    position: CustomActionsPosition[a.pos] ?? CustomActionsPosition.PRIMARY,
    target: CustomActionTarget[a.target] ?? CustomActionTarget.LIVEBOARD,
  }));
  const lbish = ['liveboard', 'liveboard-custom', 'viz', 'ai-highlights'].includes(s.section);
  if (lbish && s.exportOpts?.menuAction) {
    actions.push({
      id: '__export',
      name: s.exportOpts.actionLabel || 'Preconfigured pdf download',
      position: CustomActionsPosition.MENU,                   // the "…" overflow menu
      target: CustomActionTarget.LIVEBOARD,
    });
  }
  // "Customize Export" — same REST export, but the action opens a runtime dialog so the END USER
  // picks the format/PDF options at click-time (vs "Preconfigured pdf download", which exports with the
  // host's pre-set options). The dispatcher routes id '__export_customize' to openExportPicker().
  if (lbish && s.exportOpts?.pickerAction) {
    actions.push({
      id: '__export_customize',
      name: s.exportOpts.pickerLabel || 'Customize Export',
      position: CustomActionsPosition.MENU,                   // the "…" overflow menu
      target: CustomActionTarget.LIVEBOARD,
    });
  }
  // "Download PDF (auto)" — one action instead of a separate item per PDF builder. Injected here (not
  // created in the TS UI) so the label can't collide with ThoughtSpot's native "Download PDF". Placed
  // in the LIVEBOARD "…" (More) menu. The dispatcher routes AUTO_PDF_ACTION_ID to handleAutoPdf(),
  // which detects Muze vs native charts from the Liveboard TML and picks the matching PDF path.
  if (lbish) {
    actions.push({
      id: AUTO_PDF_ACTION_ID,
      name: 'Download PDF (auto)',
      position: CustomActionsPosition.MENU,                   // liveboard "…" (More) overflow menu
      target: CustomActionTarget.LIVEBOARD,
    });
    // The two fixed-layout builders stay available next to the auto one, for forcing a layout.
    actions.push({
      id: PDF_ACTION_ID,
      name: 'Download invoice pdf',
      position: CustomActionsPosition.MENU,
      target: CustomActionTarget.LIVEBOARD,
    });
    actions.push({
      id: PDF2_ACTION_ID,
      name: 'Download invoice pdf 2',
      position: CustomActionsPosition.MENU,
      target: CustomActionTarget.LIVEBOARD,
    });
  }
  // "Date" — a PRIMARY toolbar button (host-side date filter). Only injected when enabled in Display
  // options. The CustomAction dispatcher routes DATE_ACTION_ID → openDatePicker(), which applies
  // Today / a specific date as a runtime filter — the host-side control that sidesteps the native
  // date dialog and its un-presettable Between/Yesterday default.
  if (lbish && s.dateBtn?.enabled) {
    actions.push({
      id: DATE_ACTION_ID,
      name: 'Date',
      position: CustomActionsPosition.PRIMARY,                // visible primary button on the toolbar
      target: CustomActionTarget.LIVEBOARD,
    });
  }
  // "Display by" — a PRIMARY button scoped (metadataIds.vizIds, SDK 1.43.0+) to the table tile(s) so it
  // sits ON the table. vizs mode: the option vizzes themselves; tabs/param: the attachVizIds. With no
  // ids it falls back to a LIVEBOARD-level button so it still appears. Routed to openDisplayByPicker().
  if (displayByActive(s)) {
    const d = s.displayBy;
    const vizIds = d.mode === 'vizs' ? d.options.map(o => o.value) : d.attachVizIds;
    actions.push({
      id: DISPLAY_BY_ACTION_ID,
      name: d.label || 'Display by',
      position: CustomActionsPosition.PRIMARY,
      ...(vizIds.length
        ? { target: CustomActionTarget.VIZ, metadataIds: { vizIds } }
        : { target: CustomActionTarget.LIVEBOARD }),
    });
  }
  // Drill-through demo — "View detail". The scoping key is dataModelIds.modelColumnNames, whose
  // entries are '<modelGuid>::<columnName>' (SDK 1.43.0+ / 10.14.0.cl+). NOTE it scopes to a
  // VISUALIZATION, not to a cell: the action shows on every cell of any viz built on that column,
  // neighbouring measures included (verified live on 26.8.0.cl). That is why dtClickedMeasure()
  // reports the CONFIGURED measure rather than whichever cell was right-clicked. Without both the
  // model GUID and the column it would apply to every viz, so it is only injected when both are
  // set. The dispatcher routes it to openDetailPanel().
  const d = s.drill || {};
  if (s.section === 'drillthrough' && d.enabled && d.summaryModelId && d.measureColumn) {
    // The scoping keys are a UNION, not an intersection (verified live on 26.8.0.cl): sending
    // modelColumnNames alongside vizIds still put the action on every viz built on the column.
    // So pinned vizzes REPLACE the column scope rather than narrowing it.
    const scope = d.actionVizIds?.length
      ? { metadataIds: { vizIds: d.actionVizIds } }
      : { dataModelIds: { modelColumnNames: [`${d.summaryModelId}::${d.measureColumn}`] } };
    actions.push({
      id: DT_ACTION_ID,
      name: d.actionLabel || 'View detail',
      position: CustomActionsPosition.CONTEXTMENU,            // right-click menu on the data point
      target: CustomActionTarget.VIZ,                         // per-viz, so the clicked row comes through
      ...scope,
    });
    // Companion action on the same cells — routed to openPayloadPanel() to show the raw payload.
    actions.push({
      id: PAYLOAD_ACTION_ID,
      name: 'View payload',
      position: CustomActionsPosition.CONTEXTMENU,
      target: CustomActionTarget.VIZ,
      ...scope,
    });
  }
  return actions;
}

// — Custom export (REST /report/liveboard) — full control over the exported file —
function sectionExport(s) {
  const eo = s.exportOpts || {};
  const c = el('div', 'sec-body');
  c.appendChild(el('div', 'sec-note',
    'Export via the REST Report API instead of the native modal — you control every option (and which ones the user sees). The current active filters are baked in.'));

  c.appendChild(enumSelect('Format', eo.format, [
    { value: 'PDF', label: 'PDF' }, { value: 'XLSX', label: 'XLSX' },
    { value: 'CSV', label: 'CSV (zip if multi-viz)' }, { value: 'PNG', label: 'PNG' },
  ], v => setExportOpt('format', v), 'XLSX keeps full pivot/cross-tab formatting; CSV & XLSX never truncate.'));

  if (eo.format === 'PDF') {
    c.appendChild(enumSelect('Page layout', eo.pageSize, [
      { value: 'A4', label: 'A4 pages (page breaks)' },
      { value: 'CONTINUOUS', label: 'Continuous — beta, needs enablement' },
    ], v => setExportOpt('pageSize', v), 'A4 (GA) forces page breaks between visualizations. Continuous matches the on-screen layout but is beta — ThoughtSpot Support must enable it, or the API returns 400.'));
    c.appendChild(enumSelect('Orientation', eo.orientation, [
      { value: 'LANDSCAPE', label: 'Landscape' }, { value: 'PORTRAIT', label: 'Portrait' },
    ], v => setExportOpt('orientation', v)));
    if (exportVizIds(s, eo).length) c.appendChild(el('div', 'fld-hint', 'Scoped to the selected visualization'));
    c.appendChild(truncateToggle(eo.truncateTable, v => setExportOpt('truncateTable', v), exportVizIds(s, eo).length > 0));
    c.appendChild(toggleField('Include cover page', eo.includeCoverPage, v => setExportOpt('includeCoverPage', v)));
    c.appendChild(toggleField('Include filter page', eo.includeFilterPage, v => setExportOpt('includeFilterPage', v)));
    c.appendChild(toggleField('Include page numbers', eo.includePageNumber, v => setExportOpt('includePageNumber', v)));
    c.appendChild(toggleField('Include logo', eo.includeCustomLogo, v => setExportOpt('includeCustomLogo', v)));
    c.appendChild(textField('Footer text', eo.footerText, v => setExportOpt('footerText', v), 'e.g. Confidential'));
  }

  c.appendChild(toggleField('Hide native Download in embed', eo.hideNativeDownload, v => setExportOpt('hideNativeDownload', v),
    'Removes the built-in Download action so users can export only via your button — full control over the output.'));

  c.appendChild(toggleField('Add “Preconfigured pdf download” to Liveboard menu', eo.menuAction, v => setExportOpt('menuAction', v),
    'Adds a custom action in the Liveboard “…” menu that exports immediately with the options set above. ThoughtSpot fires EmbedEvent.CustomAction; the host catches it and runs this REST export.'));
  if (eo.menuAction) c.appendChild(textField('Menu action label', eo.actionLabel, v => setExportOpt('actionLabel', v || 'Preconfigured pdf download'), 'Preconfigured pdf download'));

  c.appendChild(toggleField('Add “Customize Export” to Liveboard menu', eo.pickerAction, v => setExportOpt('pickerAction', v),
    'Adds a second menu action that opens a selection dialog so the end user picks the format & PDF options at export time, then downloads. The options above seed the dialog’s defaults.'));
  if (eo.pickerAction) c.appendChild(textField('Picker action label', eo.pickerLabel, v => setExportOpt('pickerLabel', v || 'Customize Export'), 'Customize Export'));

  const btn = el('button', 'sec-apply', '⬇ Export now (test)');
  btn.type = 'button';
  btn.style.marginTop = '10px';
  btn.addEventListener('click', () => runExport(btn));
  c.appendChild(btn);

  let active = 0;
  if (eo.format !== 'PDF') active++;
  if (eo.truncateTable) active++;
  if (eo.hideNativeDownload) active++;
  return accordion('Export options', active, c);
}
// Inspector controls for the "Display by" button. Every edit re-renders: the button, its vizIds
// scope and the initial visibleVizs are all init-time embed config.
function displayByUi(c, s) {
  const d = s.displayBy;
  const set = (patch) => { setState({ displayBy: { ...getState().displayBy, ...patch } }); };
  const redo = () => { renderInspector(); render(); };
  c.appendChild(el('div', 'sub-lbl', 'Display-by button'));
  c.appendChild(toggleField('Show “Display by” button', d.enabled, v => { set({ enabled: v }); redo(); },
    'Adds a Primary button scoped to a table tile. Clicking it opens a host-side picker that switches what the Liveboard shows — one embed, no second iframe. Off by default.'));
  if (!d.enabled) return;
  c.appendChild(textField('Button label', d.label, v => { set({ label: v || 'Display by' }); render(); }, 'Display by'));
  c.appendChild(enumSelect('Switch via', d.mode, [
    { value: 'vizs', label: 'Visualizations (SetVisibleVizs)' },
    { value: 'tabs', label: 'Tabs (SetActiveTab)' },
    { value: 'param', label: 'Parameter (UpdateParameters)' },
  ], v => { set({ mode: v }); redo(); },
    'vizs = the Liveboard holds one table per grouping; HostEvent.SetVisibleVizs shows the chosen one. tabs = one tab per grouping; HostEvent.SetActiveTab. param = one parameter-driven table; HostEvent.UpdateParameters.'));

  const valueLbl = d.mode === 'vizs' ? 'viz id' : d.mode === 'tabs' ? 'tab id' : 'parameter value';
  const opts = d.options;
  const writeOpts = (next) => { set({ options: next }); redo(); };
  opts.forEach((o, i) => {
    const row = el('div', 'frow');
    const li = el('input', 'inp inp-sm'); li.placeholder = 'label'; li.value = o.label;
    const vi = el('input', 'inp inp-sm'); vi.placeholder = valueLbl; vi.value = o.value;
    const commit = () => {
      const next = getState().displayBy.options.map((x, j) => j === i ? { label: li.value.trim(), value: vi.value.trim() } : x);
      set({ options: next }); render();
    };
    li.addEventListener('change', commit); vi.addEventListener('change', commit);
    const x = el('button', 'frow-go', '✕'); x.type = 'button'; x.setAttribute('aria-label', `Remove option ${o.label || o.value}`);
    x.addEventListener('click', () => writeOpts(opts.filter((_, j) => j !== i)));
    row.append(li, vi, x);
    c.appendChild(row);
  });
  if (d.mode === 'vizs' && connected && s.liveboardId && vizCache[s.liveboardId] === undefined && !_vizLoading.has(s.liveboardId)) {
    loadViz(s.liveboardId).then(() => renderInspector());   // connected-gated, same S10 fence as the drill picker
  }
  const allViz = d.mode === 'vizs' ? (vizCache[s.liveboardId] || []) : [];
  if (d.mode === 'vizs' && allViz.length) {
    c.appendChild(labeledSelect('Add table from this Liveboard', '', allViz.filter(v => !opts.some(o => o.value === v.id)),
      v => { if (v && opts.length < 20) writeOpts([...opts, { label: (allViz.find(a => a.id === v) || {}).name || v, value: v }]); },
      '', false));
  }
  const add = el('button', 'sec-add', '＋ Add option'); add.type = 'button';
  add.addEventListener('click', () => { if (opts.length < 20) writeOpts([...opts, { label: '', value: '' }]); });
  c.appendChild(add);
  c.appendChild(el('div', 'fld-hint', 'Rows with an empty value are dropped on the next load. The first option is the initial view.'));

  const idList = (label, key, hint) => {
    c.appendChild(textField(label, d[key].join(', '), v => {
      set({ [key]: v.split(',').map(x => x.trim()).filter(Boolean).slice(0, 50) }); redo();
    }, 'viz GUID, viz GUID, …'));
    c.appendChild(el('div', 'fld-hint', hint));
  };
  if (d.mode === 'vizs') idList('Keep visible (charts)', 'keepVisible', 'Comma-separated viz ids that stay on screen next to the chosen table (SetVisibleVizs replaces the visible set, so the charts must be listed).');
  else idList('Attach to viz(s)', 'attachVizIds', 'Comma-separated viz ids that get the button (metadataIds.vizIds). Empty = a Liveboard-level button.');
  if (d.mode === 'param') c.appendChild(textField('Parameter name', d.paramName, v => { set({ paramName: v }); }, 'e.g. Display By'));
}
function setExportOpt(key, value) {
  const s = getState();
  setState({ exportOpts: { ...s.exportOpts, [key]: value } });
  renderInspector();
  refreshCode();
  // These change what the embed renders (hidden Download / injected menu actions), so re-embed.
  if (['hideNativeDownload', 'menuAction', 'actionLabel', 'pickerAction', 'pickerLabel'].includes(key)) render();
}

// Run the REST export with the host's configured options; bakes in active (and cfb) filters.
async function runExport(btn) {
  return performReportExport(getState().exportOpts || {}, btn);
}

// Shared REST-export runner: exports the current liveboard with the given options object, baking in
// the active runtime + custom-filter-bar filters. Used by runExport (pre-set opts) AND the
// "Customize Export" dialog (opts the end user just picked). Returns true on a successful download.
async function performReportExport(eo, btn) {
  const s = getState();
  if (!s.host || !s.liveboardId) { toast('Connect and pick a liveboard first.'); return false; }
  const format = (eo.format || 'PDF').toUpperCase();
  const overrideFilters = [
    ...s.activeFilters.filter(f => f.values && f.values.length).map(f => ({ column_name: f.columnName, values: f.values })),
    ...Object.entries(cfbSelected).filter(([, v]) => v && v.length).map(([col, v]) => ({ column_name: col, values: v })),
  ];
  let vizIds = exportVizIds(s, eo);
  if (eo.scope === 'specific' && !vizIds.length) { toast('Pick at least one visualization.'); return false; } // never fall back to a whole-Liveboard export
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '⬇ …'; }
  const done = showBusy(`Preparing ${format} download…`);
  if (wholePdfAllRows(s, eo)) {
    // A whole-Liveboard PDF ignores truncate_table:false (long tables get cut) — listing every viz id fixes it.
    await loadViz(s.liveboardId);
    if (vizCache[s.liveboardId] === null) { delete vizCache[s.liveboardId]; await loadViz(s.liveboardId); } // retry a past failure once
    const list = vizCache[s.liveboardId];
    vizIds = (list || []).map(v => v.id);
    if (!vizIds.length) {
      logEvent('Export', `${list ? 'No visualizations listed' : "Couldn't list visualizations"} — whole-Liveboard export, long tables may be cut off`);
      if (!list) toast("Couldn't list visualizations — long tables may be cut off");
    }
  }
  logEvent('Export', `report/liveboard ${format} → ${s.liveboardId}${vizIds.length ? ` [${vizIds.length} viz]` : ''}${overrideFilters.length ? ` (${overrideFilters.length} filter(s))` : ''}`);
  try {
    const res = await Discovery.downloadLiveboardReport(s.host, s.liveboardId, format, overrideFilters, eo, vizIds);
    if (!res.ok) {
      logEvent('Export', `✗ HTTP ${res.status ?? '?'} — ${res.error}`); // REST message/debug text, verbatim
      done();
      if (res.status === 401 || res.status === 403) {
        toast('Not authorized — log in at the host or use a token.');
      } else if (res.status === 400 && format === 'PDF' && eo.pageSize === 'CONTINUOUS') {
        toast('400 — Continuous PDF is beta and likely not enabled on this instance. Switch Page layout to A4.');
      } else {
        toast(`${format} export failed: ${res.error}`.slice(0, 300));
      }
      return false;
    }
    saveBlob(res.blob, `liveboard-${s.liveboardId}.${res.ext}`);
    logEvent('Export', `✓ ${res.ext.toUpperCase()} downloaded`);
    done(`✓ ${res.ext.toUpperCase()} downloaded`, 'success');
    return true;
  } catch (e) {
    logEvent('Export', `✗ ${e.message}`);
    done();
    toast(`${format} export failed: ${e.message}`);
    return false;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old; }
  }
}

// "Customize Export" — an in-embed selection screen. Opens a centered modal seeded from the host's
// configured export options; the end user tweaks the format & PDF knobs, then Export downloads via
// the same REST Report API path (active filters baked in). The tweaks are EPHEMERAL — they never
// overwrite the host's saved exportOpts (a working copy is used).
function openExportPicker() {
  const s = getState();
  if (!s.host || !s.liveboardId) { toast('Connect and pick a liveboard first.'); return; }
  // Don't stack dialogs if the action is clicked twice.
  document.getElementById('export-modal')?.remove();

  // scope/vizIds: dialog-only, never persisted. Opened from the Single-Viz section → preselect its viz.
  const inViz = s.section === 'viz' && !!s.vizId;
  const opts = { ...(s.exportOpts || {}), scope: inViz ? 'specific' : 'all', vizIds: inViz ? [s.vizId] : [] };
  // Same S10 fence as the other loadViz sites: no credentialed call until the host is confirmed.
  if (connected) loadViz(s.liveboardId).then(() => renderBody());
  let go, busy = false; // Export button (assigned below) + in-flight flag; syncGo() is the one place its disabled state is derived
  const syncGo = () => { if (go) go.disabled = busy || (opts.scope === 'specific' && !opts.vizIds.length); };

  const modal = el('div', 'modal'); modal.id = 'export-modal';
  const scrim = el('div', 'modal-scrim');
  const panel = el('div', 'modal-panel modal-panel--center');
  const close = () => { modal.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  scrim.addEventListener('click', close);
  document.addEventListener('keydown', onKey);

  const head = el('div', 'modal-head',
    '<div><div class="modal-title">Customize Export</div>' +
    '<div class="modal-sub">Pick your options, then export. The current active filters are applied.</div></div>');
  const x = el('button', 'modal-close', '✕'); x.type = 'button'; x.addEventListener('click', close);
  head.appendChild(x);

  const body = el('div', 'modal-body');
  const renderBody = () => {
    body.innerHTML = '';
    body.appendChild(enumSelect('Format', opts.format, [
      { value: 'PDF', label: 'PDF' }, { value: 'XLSX', label: 'XLSX' },
      { value: 'CSV', label: 'CSV (zip if multi-viz)' }, { value: 'PNG', label: 'PNG' },
    ], v => { opts.format = v; renderBody(); }, 'XLSX keeps full pivot/cross-tab formatting; CSV & XLSX never truncate.'));

    // Scope: whole Liveboard (default) or specific visualizations from the Liveboard's viz list.
    const specific = opts.scope === 'specific';
    body.appendChild(enumSelect('Scope', specific ? 'specific' : 'all', [
      { value: 'all', label: 'Whole Liveboard' }, { value: 'specific', label: 'Specific visualization(s)' },
    ], v => { opts.scope = v; if (v === 'all') opts.vizIds = []; renderBody(); }));
    if (specific) {
      const vizzes = vizCache[s.liveboardId];
      const grp = el('div', 'viz-pick'); grp.setAttribute('role', 'group'); grp.setAttribute('aria-label', 'Visualizations to export');
      const hd = el('div', 'fld-lbl'); hd.textContent = 'Visualizations to export'; body.appendChild(hd);
      const msg = (txt, retry) => {
        const m = el('div', 'sec-note'); m.setAttribute('aria-live', 'polite'); m.textContent = txt;
        if (retry) { const b = el('button', 'sec-apply ghost'); b.type = 'button'; b.textContent = 'Retry'; b.addEventListener('click', () => { delete vizCache[s.liveboardId]; loadViz(s.liveboardId).then(() => renderBody()); renderBody(); }); m.append(' ', b); }
        return m;
      };
      if (vizzes === undefined) body.appendChild(msg('Loading visualizations…'));
      else if (vizzes === null) body.appendChild(msg('Could not load the visualization list.', true));
      else if (!vizzes.length) body.appendChild(msg('This Liveboard has no visualizations to export.'));
      else {
        for (const v of vizzes) {
          const row = el('label', 'viz-pick-row'); // viz names are TS-derived → textContent only
          const cb = el('input'); cb.type = 'checkbox'; cb.checked = opts.vizIds.includes(v.id); cb.dataset.vizId = v.id;
          const nm = el('span'); nm.textContent = v.name;
          cb.addEventListener('change', () => {
            opts.vizIds = cb.checked ? [...opts.vizIds, v.id] : opts.vizIds.filter(x => x !== v.id);
            renderBody();
            [...body.querySelectorAll('input[data-viz-id]')].find(i => i.dataset.vizId === v.id)?.focus(); // keep keyboard place
          });
          row.append(cb, nm);
          grp.appendChild(row);
        }
        body.appendChild(grp);
      }
      if (!opts.vizIds.length) { const n = el('div', 'sec-note sec-note--warn'); n.setAttribute('role', 'status'); n.textContent = 'Pick at least one visualization'; body.appendChild(n); }
    }
    syncGo();

    if (opts.format === 'PDF') {
      body.appendChild(enumSelect('Page layout', opts.pageSize, [
        { value: 'A4', label: 'A4 pages (page breaks)' },
        { value: 'CONTINUOUS', label: 'Continuous — beta, needs enablement' },
      ], v => { opts.pageSize = v; }, 'A4 (GA) forces page breaks. Continuous matches the on-screen layout but is beta.'));
      body.appendChild(enumSelect('Orientation', opts.orientation, [
        { value: 'LANDSCAPE', label: 'Landscape' }, { value: 'PORTRAIT', label: 'Portrait' },
      ], v => { opts.orientation = v; }));
      body.appendChild(truncateToggle(opts.truncateTable, v => { opts.truncateTable = v; }, exportVizIds(s, opts).length > 0));
      body.appendChild(toggleField('Include cover page', opts.includeCoverPage, v => { opts.includeCoverPage = v; }));
      body.appendChild(toggleField('Include filter page', opts.includeFilterPage, v => { opts.includeFilterPage = v; }));
      body.appendChild(toggleField('Include page numbers', opts.includePageNumber, v => { opts.includePageNumber = v; }));
      body.appendChild(toggleField('Include logo', opts.includeCustomLogo, v => { opts.includeCustomLogo = v; }));
      body.appendChild(textField('Footer text', opts.footerText, v => { opts.footerText = v; }, 'e.g. Confidential'));
    }
  };
  renderBody();

  const foot = el('div', 'modal-foot');
  const cancel = el('button', 'sec-apply ghost', 'Cancel'); cancel.type = 'button'; cancel.addEventListener('click', close);
  go = el('button', 'sec-apply', '⬇ Export'); go.type = 'button';
  syncGo();
  go.addEventListener('click', async () => {
    busy = true; syncGo();
    const ok = await performReportExport(opts, go);
    busy = false; syncGo(); // re-derive (the runner's finally just set disabled=false)
    if (ok) close();
  });
  foot.append(cancel, go);

  panel.append(head, body, foot);
  modal.append(scrim, panel);
  document.body.appendChild(modal);
}

// ── "Date" primary custom action → host-side date filter ──────────────────────
// The PRIMARY "Date" toolbar button (injected when Display options › "Show Date primary button" is
// on) routes here. It applies Today / a specific date as a runtime filter, so the value is fully
// host-controlled — no native date dialog, no un-presettable Between/Yesterday default.

// Local YYYY-MM-DD for "today" (matches what an <input type="date"> shows).
function todayISO() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ThoughtSpot date runtime filters expect epoch seconds at **UTC** midnight (per the SDK docs +
// EXACT_DATE examples: 1710460800 = 2024-03-15 00:00:00 UTC). Using LOCAL midnight offsets the value
// by the browser's tz and the filter silently misses. So compute UTC. (Also: date epoch values MUST
// be passed to the SDK as NUMBERS, not strings — see numify()/how these are triggered.)
function isoToEpochSec(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 1000);
}
// Last second of that UTC day (23:59:59) — the inclusive upper bound for a day/range (EXACT_DATE_RANGE
// high_epoch is the end of the day, e.g. 1735689599 = 2024-12-31 23:59:59 UTC).
function isoToEndOfDayEpochSec(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d + 1) / 1000) - 1;
}
// Epoch SECONDS at LOCAL NOON of an ISO date. Used ONLY for the visible Liveboard-filter path
// (HostEvent.UpdateFilters): TS renders that value in the VIEWER's timezone, so a UTC-midnight value
// (or a bare YYYY-MM-DD string, which TS parses as UTC) lands one day early west of UTC. Noon-local
// keeps the instant inside the picked calendar day for any viewer tz within ±12h. (The runtime-filter
// path keeps UTC day-bounds — that matches TS's documented epoch examples and query semantics.)
function isoToLocalNoonEpochSec(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.floor(new Date(y, m - 1, d, 12, 0, 0).getTime() / 1000);
}
// Reverse of isoToEpochSec — epoch seconds → YYYY-MM-DD using UTC parts (so a value round-trips
// through a <input type="date"> unchanged). Empty string for anything non-numeric.
function epochSecToISO(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n)) return '';
  const d = new Date(n * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}
// Runtime-filter values for a filter row, coercing DATE rows' epoch strings to NUMBERS (TS silently
// ignores date epochs sent as strings). Text/number rows keep their string values untouched.
function dateAwareValues(f) {
  if (f?.dataType !== 'date') return f?.values || [];
  return (f.values || []).map(Number).filter(Number.isFinite);
}

// Map a runtime-filter ROW to a HostEvent.UpdateFilters payload filter (updates the VISIBLE chip).
// Date rows carry a `type` (EXACT_DATE / EXACT_DATE_RANGE) with NUMERIC local-noon epochs (so the chip
// shows the picked day in the viewer tz); text/number rows omit `type` and pass their values through.
function activeFilterToLiveboardFilter(f) {
  const column = (f.columnName || '').trim();
  const opKey = f.opKey || 'EQ';
  if (f.dataType === 'date') {
    // Stored values are UTC epochs → back to the calendar day (ISO) → local-noon epoch for display.
    const noons = (f.values || []).map(epochSecToISO).filter(Boolean).map(isoToLocalNoonEpochSec);
    if (RANGE_OPERATORS.has(opKey)) return { column, oper: 'BW_INC', values: noons, type: 'EXACT_DATE_RANGE' };
    return { column, oper: opKey, values: noons.slice(0, 1), type: 'EXACT_DATE' };
  }
  return { column, oper: opKey, values: f.values || [] };
}

// spec: 'YYYY-MM-DD' (single day) | { from, to } (range) | null (clear). Routes to the runtime-filter
// layer or the visible Liveboard-filter layer per state.dateBtn.applyVia.
function applyDateFilter(column, spec) {
  if (!currentEmbed) { toast('Render a liveboard first.'); return; }
  if ((getState().dateBtn?.applyVia || 'runtime') === 'liveboard') applyDateFilterViaLiveboard(column, spec);
  else applyDateFilterViaRuntime(column, spec);
}

// Runtime-filter layer (HostEvent.UpdateRuntimeFilters): an INVISIBLE filter that ANDs with the
// board's own filters and never shows in the filter bar. We resend the existing runtime/filter-bar
// filters (minus this column) alongside it. Both a single day and a {from,to} range go as BW_INC over
// UTC epoch-second bounds (NUMBERS) — a full-day span matches DATE and DATE_TIME columns. null clears.
function applyDateFilterViaRuntime(column, spec) {
  const base = buildParentRuntimeFilters().filter(f => f.columnName !== column);
  let logVal = 'cleared';
  let toastMsg = 'Date filter cleared';
  if (spec && typeof spec === 'object' && spec.from && spec.to) {
    const [startIso, endIso] = isoToEpochSec(spec.from) <= isoToEpochSec(spec.to)
      ? [spec.from, spec.to] : [spec.to, spec.from];
    const lo = isoToEpochSec(startIso), hi = isoToEndOfDayEpochSec(endIso);
    base.push({ columnName: column, operator: RuntimeFilterOp.BW_INC, values: [lo, hi] });
    logVal = `BW_INC ${startIso}…${endIso} (epoch ${lo}–${hi})`;
    toastMsg = `Date filter: ${column} ${startIso} → ${endIso}`;
  } else if (typeof spec === 'string' && spec) {
    const lo = isoToEpochSec(spec), hi = isoToEndOfDayEpochSec(spec);
    base.push({ columnName: column, operator: RuntimeFilterOp.BW_INC, values: [lo, hi] });
    logVal = `BW_INC ${spec} (full day, epoch ${lo}–${hi})`;
    toastMsg = `Date filter: ${column} on ${spec}`;
  }
  try {
    // base is the full desired set (existing filters minus this column, plus the new date filter, or
    // just the rest on clear) — pushRuntimeFilters clears any previously-applied column that dropped off.
    pushRuntimeFilters(base);
    logEvent('CustomAction', `Date filter (runtime) → ${column} ${logVal}`);
    toast(toastMsg, 'success');
  } catch (e) {
    logEvent('CustomAction', `✗ Date filter: ${e.message}`);
    toast('Could not apply date filter.', 'error');
  }
}

// Visible Liveboard-filter layer (HostEvent.UpdateFilters): updates the VALUE of a date filter the
// board already has on this column (moves the on-screen chip). Sends the date as a NUMERIC epoch at
// local NOON + a date `type` (EXACT_DATE / EXACT_DATE_RANGE) so the chip shows the picked day in the
// viewer tz (a YYYY-MM-DD string renders one day early west of UTC). Requires the column to already be
// a filter on the board; clearing a date filter via empty values is not supported by the SDK.
function applyDateFilterViaLiveboard(column, spec) {
  if (!spec) {
    toast('Clearing a Liveboard date filter isn’t supported by the SDK — reset the board, or switch Apply via → Runtime filter.', 'error');
    logEvent('CustomAction', `✗ Date filter (liveboard): clear not supported`);
    return;
  }
  let filter, logVal, toastMsg;
  if (typeof spec === 'object' && spec.from && spec.to) {
    const [startIso, endIso] = spec.from <= spec.to ? [spec.from, spec.to] : [spec.to, spec.from];
    filter = { column, oper: 'BW_INC', values: [isoToLocalNoonEpochSec(startIso), isoToLocalNoonEpochSec(endIso)], type: 'EXACT_DATE_RANGE' };
    logVal = `EXACT_DATE_RANGE ${startIso}…${endIso}`;
    toastMsg = `Liveboard filter: ${column} ${startIso} → ${endIso}`;
  } else {
    filter = { column, oper: 'EQ', values: [isoToLocalNoonEpochSec(spec)], type: 'EXACT_DATE' };
    logVal = `EXACT_DATE ${spec}`;
    toastMsg = `Liveboard filter: ${column} on ${spec}`;
  }
  try {
    currentEmbed.trigger(HostEvent.UpdateFilters, { filter });
    logEvent('CustomAction', `Date filter (liveboard) → ${column} ${logVal}`);
    toast(toastMsg, 'success');
  } catch (e) {
    logEvent('CustomAction', `✗ Date filter: ${e.message}`);
    toast(`Could not update the Liveboard filter — is “${column}” a filter on this board?`, 'error');
  }
}

function openDatePicker() {
  const s = getState();
  if (!currentEmbed) { toast('Render a liveboard first.'); return; }
  const column = (s.dateBtn?.column || 'Order Date').trim() || 'Order Date';
  document.getElementById('date-modal')?.remove();

  let mode = 'today';           // 'today' | 'on' | 'range'
  let onDate = todayISO();
  let fromDate = todayISO();
  let toDate = todayISO();

  const modal = el('div', 'modal'); modal.id = 'date-modal';
  const scrim = el('div', 'modal-scrim');
  const panel = el('div', 'modal-panel modal-panel--center');
  const close = () => { modal.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  scrim.addEventListener('click', close);
  document.addEventListener('keydown', onKey);

  // Head — column via textContent (it's serialized into the untrusted #s= hash, so never innerHTML it).
  const head = el('div', 'modal-head');
  const htxt = el('div');
  htxt.appendChild(el('div', 'modal-title', 'Date filter'));
  const sub = el('div', 'modal-sub');
  const strong = document.createElement('strong'); strong.textContent = column;
  const viaLiveboard = (s.dateBtn?.applyVia || 'runtime') === 'liveboard';
  sub.append('Applies to ', strong, viaLiveboard
    ? ' via HostEvent.UpdateFilters (updates the visible Liveboard filter).'
    : ' via HostEvent.UpdateRuntimeFilters (invisible; ANDs with existing filters).');
  htxt.appendChild(sub);
  const xbtn = el('button', 'modal-close', '✕'); xbtn.type = 'button'; xbtn.addEventListener('click', close);
  head.append(htxt, xbtn);

  const body = el('div', 'modal-body');
  const renderBody = () => {
    body.innerHTML = '';
    body.appendChild(enumSelect('When', mode, [
      { value: 'today', label: 'Today (recomputed on each click)' },
      { value: 'on', label: 'On a specific date' },
      { value: 'range', label: 'Between two dates (range)' },
    ], v => { mode = v; renderBody(); }));
    if (mode === 'on') {
      const fld = el('div', 'fld');
      fld.appendChild(el('label', 'fld-lbl', 'Date'));
      const inp = el('input', 'inp'); inp.type = 'date'; inp.value = onDate;
      inp.addEventListener('change', () => { onDate = inp.value; });
      fld.appendChild(inp);
      body.appendChild(fld);
    } else if (mode === 'range') {
      const fromF = el('div', 'fld');
      fromF.appendChild(el('label', 'fld-lbl', 'From'));
      const fromInp = el('input', 'inp'); fromInp.type = 'date'; fromInp.value = fromDate;
      fromInp.addEventListener('change', () => { fromDate = fromInp.value; });
      fromF.appendChild(fromInp);
      const toF = el('div', 'fld');
      toF.appendChild(el('label', 'fld-lbl', 'To'));
      const toInp = el('input', 'inp'); toInp.type = 'date'; toInp.value = toDate;
      toInp.addEventListener('change', () => { toDate = toInp.value; });
      toF.appendChild(toInp);
      toF.appendChild(el('div', 'fld-hint', 'Sent as RuntimeFilterOp.BW_INC (between, inclusive) with two epoch-second values.'));
      body.append(fromF, toF);
    }
  };
  renderBody();

  const foot = el('div', 'modal-foot');
  const clear = el('button', 'sec-apply ghost', 'Clear'); clear.type = 'button';
  clear.addEventListener('click', () => { applyDateFilter(column, null); close(); });
  const cancel = el('button', 'sec-apply ghost', 'Cancel'); cancel.type = 'button'; cancel.addEventListener('click', close);
  const go = el('button', 'sec-apply', 'Apply'); go.type = 'button';
  go.addEventListener('click', () => {
    if (mode === 'range') {
      if (!fromDate || !toDate) { toast('Pick both a From and a To date.'); return; }
      applyDateFilter(column, { from: fromDate, to: toDate });
    } else {
      const iso = mode === 'today' ? todayISO() : onDate;
      if (!iso) { toast('Pick a date.'); return; }
      applyDateFilter(column, iso);
    }
    close();
  });
  foot.append(clear, cancel, go);

  panel.append(head, body, foot);
  modal.append(scrim, panel);
  document.body.appendChild(modal);
}

// "Display by" picker — host-side modal listing the configured options; choosing one switches the
// view with the mode's HostEvent. Option labels/values come from the #s= hash: textContent only.
function applyDisplayBy(opt) {
  const d = getState().displayBy;
  if (!currentEmbed) { toast('Render a liveboard first.'); return; }
  let evt, payload, evtName;
  if (d.mode === 'tabs') { evtName = 'SetActiveTab'; evt = HostEvent.SetActiveTab; payload = { tabId: opt.value }; }
  else if (d.mode === 'param') {
    if (!d.paramName) { toast('Set a parameter name in Display options first.', 'error'); return; }
    evtName = 'UpdateParameters'; evt = HostEvent.UpdateParameters; payload = [{ name: d.paramName, value: opt.value }];
  } else { evtName = 'SetVisibleVizs'; evt = HostEvent.SetVisibleVizs; payload = [...new Set([...d.keepVisible, opt.value])]; }
  try {
    currentEmbed.trigger(evt, payload);
    displayByChoice = opt.value;
    logEvent('CustomAction', `${d.label || 'Display by'} → ${opt.label || opt.value} (HostEvent.${evtName})`);
    toast(`${d.label || 'Display by'}: ${opt.label || opt.value}`, 'success');
  } catch (e) {
    logEvent('CustomAction', `✗ Display by: ${e.message}`);
    toast(`Could not switch the view: ${e.message}`, 'error');
  }
}
function openDisplayByPicker() {
  const d = getState().displayBy;
  if (!currentEmbed) { toast('Render a liveboard first.'); return; }
  if (!d.options.length) { toast('Add options to the “Display by” button first.'); return; }
  document.getElementById('displayby-modal')?.remove();
  const modal = el('div', 'modal'); modal.id = 'displayby-modal';
  const scrim = el('div', 'modal-scrim');
  const panel = el('div', 'modal-panel modal-panel--center');
  const close = () => { modal.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  scrim.addEventListener('click', close);
  document.addEventListener('keydown', onKey);

  const head = el('div', 'modal-head');
  const htxt = el('div');
  const title = el('div', 'modal-title'); title.textContent = d.label || 'Display by';
  const sub = el('div', 'modal-sub');
  sub.textContent = ({ vizs: 'HostEvent.SetVisibleVizs', tabs: 'HostEvent.SetActiveTab', param: 'HostEvent.UpdateParameters' })[d.mode];
  htxt.append(title, sub);
  const xbtn = el('button', 'modal-close', '✕'); xbtn.type = 'button'; xbtn.addEventListener('click', close);
  head.append(htxt, xbtn);

  const body = el('div', 'modal-body');
  const chips = el('div', 'dpre');
  d.options.forEach(o => {
    const b = el('button', 'sec-apply' + (o.value === displayByChoice ? '' : ' ghost')); b.type = 'button';
    b.textContent = (o.value === displayByChoice ? '✓ ' : '') + (o.label || o.value);
    b.addEventListener('click', () => { applyDisplayBy(o); close(); });
    chips.appendChild(b);
  });
  body.appendChild(chips);

  panel.append(head, body);
  modal.append(scrim, panel);
  document.body.appendChild(modal);
}

// Edit Columns: open the column picker for the tile the Table view shows. From the Table
// view's own button the payload's user (embedAnswerData.user, verified live) is the one signed into the
// iframe, so a different one re-renders first (render() removes #cc-modal, so the dialog opens after).
function ccOpenDialog({ payload } = {}) {
  const s = getState(), vizId = ccPick(s)?.vizId;
  const tile = vizId ? ccTiles.get(ccTileKey(s, vizId)) : null;
  if (!tile?.ok) { toast('The tile hasn’t been read yet.'); return; }
  if (payload && ccNoteUser(payload)) { renderInspector(); render(); }
  openColumnsDialog({
    tile,
    prefs: readColPrefs(ccPrefKey(s, vizId)),
    userLabel: ccUsers.get(s.host)?.name || 'an unknown user',
    onApply: next => {
      if (!writeColPrefs(ccPrefKey(getState(), vizId), next)) return false;
      logEvent('Columns', `Saved: ${next.hidden.length} hidden`);
      return true;
    },
    // The dialog has closed (focus restored) before this runs; the default re-render replaces the opener
    // (inspector button or table iframe), so land focus on the inspector button / table container.
    onApplied: (() => {
      renderInspector(); render();
      if (!document.activeElement || document.activeElement === document.body) ccFocusTarget()?.focus();
    }),
    fallbackFocus: ccFocusTarget,
  });
}
// Where focus goes when the picker's opener is gone: an inspector "Open" button if one is visible (the
// inspector is display:none at ≤860px), else the embed container (made focusable on demand).
function ccFocusTarget() {
  const btn = [...document.querySelectorAll('#insp-body button[data-cc-open]')].find(b => !b.disabled && b.getClientRects().length);
  if (btn) return btn;
  const box = $('#ts-embed-container');
  if (box && !box.hasAttribute('tabindex')) box.tabIndex = -1;
  return box;
}

// — Runtime filters (live, HostEvent) —
function sectionFilters(s) {
  const c = el('div', 'sec-body');
  const via = s.activeFilterVia || 'runtime';
  // Apply-mechanism selector: the invisible runtime layer vs the board's own visible filter chips.
  c.appendChild(enumSelect('Apply via', via, [
    { value: 'runtime', label: 'Runtime filter (invisible, ANDs)' },
    { value: 'liveboard', label: 'Liveboard filter (updates visible chip)' },
  ], v => { setState({ activeFilterVia: v }); renderInspector(); },
    'Runtime = HostEvent.UpdateRuntimeFilters: an invisible layer that ANDs with the board’s own filters (never shows in the filter bar). Liveboard = HostEvent.UpdateFilters: updates the VALUE of a filter the board already has (moves the on-screen chip). Liveboard mode needs the column to already be a filter on the board.'));
  if (via === 'liveboard') {
    c.appendChild(el('div', 'sec-note',
      'Updates existing Liveboard filter chips via HostEvent.UpdateFilters — the change shows in the filter bar. The column must already be a filter on the board; clearing a filter this way isn’t supported by the SDK.'));
  } else {
    c.appendChild(el('div', 'sec-note', 'Applied live via HostEvent.UpdateRuntimeFilters — no re-render needed.'));
    c.appendChild(el('div', 'sec-note sec-note--warn',
      '⚠ Not a security boundary. Runtime filters become visible URL params the user can edit — use them for drill-down/convenience only. For tenant isolation or per-user data, enforce it server-side with RLS / ABAC (mint a custom token with variable_values).'));
  }
  // Type-aware guidance: dates are handled specially and operators are scoped to the column type.
  c.appendChild(el('div', 'sec-note',
    'Set each column\'s type. Date columns get a date picker; the operator list is scoped to the type — ' +
    'dates: on / before / after / between · text: equals / contains / in.'));
  const rows = el('div', 'rows');
  if (s.activeFilters.length) {
    s.activeFilters.forEach((f, i) => rows.appendChild(filterRow(f, i)));
  } else {
    rows.appendChild(el('div', 'frow-empty', 'No filters yet — add a column to filter the board.'));
  }
  c.appendChild(rows);
  const add = el('button', 'sec-add', '+ Add filter');
  add.addEventListener('click', () => {
    setState({ activeFilters: [...getState().activeFilters, { columnName: '', dataType: 'text', opKey: 'EQ', values: [] }] });
    renderInspector();
  });
  const apply = el('button', 'sec-apply', via === 'liveboard' ? 'Apply to Liveboard filters' : 'Apply filters');
  apply.addEventListener('click', () => {
    if (!currentEmbed) { toast('No active embed — render one first.'); return; }
    // Each row's widgets commit to state on change; blur the focused field to flush an in-progress edit.
    if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur();
    // Validate + collect the valid rows (shared by both apply modes).
    const valid = [];
    for (const f of getState().activeFilters) {
      const col = (f.columnName || '').trim();
      if (!col) continue;
      const opKey = f.opKey || 'EQ';
      if (RuntimeFilterOp[opKey] === undefined) { toast(`Unknown operator: ${opKey}`); return; }
      const values = dateAwareValues(f);
      if (RANGE_OPERATORS.has(opKey) && values.length !== 2) {
        toast(`${opKey} is a "between" operator — needs two values${f.dataType === 'date' ? ' (a From and a To date).' : ' (min, max).'}`);
        return;
      }
      if (!values.length) { toast(`Filter on "${col}" has no value.`); return; }
      valid.push(f);
    }
    if (!valid.length) { toast('Add at least one filter with a column name.'); return; }
    if ((getState().activeFilterVia || 'runtime') === 'liveboard') {
      // Update the board's own (visible) filters. One UpdateFilters per row — the documented form.
      try {
        valid.forEach(f => currentEmbed.trigger(HostEvent.UpdateFilters, { filter: activeFilterToLiveboardFilter(f) }));
        logEvent('HostEvent', `UpdateFilters (${valid.length}): ${valid.map(f => f.columnName).join(', ')}`);
        refreshCode();
      } catch (e) { logEvent('HostEvent', `✗ UpdateFilters: ${e.message}`); toast(`Filter error: ${e.message}`); }
    } else {
      // Invisible runtime layer. Send the full desired set (active + custom filter-bar); pushRuntimeFilters
      // adds empty-values clears for columns applied earlier but removed now, so removals actually stick.
      try {
        const desired = buildParentRuntimeFilters().filter(f => f.columnName && f.values && f.values.length);
        pushRuntimeFilters(desired);
        refreshCode();
      } catch (e) { toast(`Filter error: ${e.message}`); }
    }
  });
  c.append(add, apply);
  return accordion('Runtime filters', s.activeFilters.length, c);
}

// A single runtime-filter row: [ column | type | operator | value widget | ✕ ]. The operator list
// and the value widget both adapt to the chosen data type — Date shows a date picker (or two, for a
// range) that stores epoch seconds; Text/Number keep a comma-separated text box. Every widget commits
// to state on change so Apply (and the code view) read a normalized filter.
function filterRow(f, i) {
  const dataType = OP_GROUPS[f.dataType] ? f.dataType : 'text';
  const r = el('div', 'frow frow--typed');
  const col = el('input', 'inp inp-sm frow-col'); col.placeholder = 'Column'; col.value = f.columnName || '';
  const typeSel = el('select', 'inp inp-sm frow-type');
  typeSel.innerHTML = [['text', 'Text'], ['number', 'Number'], ['date', 'Date']]
    .map(([v, l]) => `<option value="${v}"${v === dataType ? ' selected' : ''}>${l}</option>`).join('');
  const op = el('select', 'inp inp-sm frow-op');
  const valWrap = el('div', 'frow-valwrap');
  const del = el('button', 'frow-x', '✕');

  const renderOps = () => {
    const list = opsForType(typeSel.value);
    const cur = list.includes(op.value) ? op.value : (list.includes(f.opKey) ? f.opKey : list[0]);
    const label = typeSel.value === 'date' ? (o => DATE_OP_LABEL[o] || o) : (o => o);
    op.innerHTML = list.map(o => `<option value="${o}"${o === cur ? ' selected' : ''}>${label(o)}</option>`).join('');
  };
  const renderValue = () => {
    valWrap.innerHTML = '';
    const isRange = RANGE_OPERATORS.has(op.value);
    if (typeSel.value === 'date') {
      if (isRange) {
        const from = el('input', 'inp inp-sm frow-date-from'); from.type = 'date'; from.value = epochSecToISO(f.values?.[0]);
        const to = el('input', 'inp inp-sm frow-date-to'); to.type = 'date'; to.value = epochSecToISO(f.values?.[1]);
        from.addEventListener('change', commit); to.addEventListener('change', commit);
        valWrap.append(from, to);
      } else {
        const d = el('input', 'inp inp-sm frow-date'); d.type = 'date'; d.value = epochSecToISO(f.values?.[0]);
        d.addEventListener('change', commit);
        valWrap.append(d);
      }
    } else {
      const val = el('input', 'inp inp-sm frow-val');
      val.placeholder = isRange ? 'min, max' : 'value(s), comma-sep';
      val.value = (f.values || []).join(', ');
      val.addEventListener('change', commit);
      valWrap.append(val);
    }
  };
  const readValues = () => {
    if (typeSel.value === 'date') {
      if (RANGE_OPERATORS.has(op.value)) {
        const from = valWrap.querySelector('.frow-date-from')?.value;
        const to = valWrap.querySelector('.frow-date-to')?.value;
        if (!from || !to) return [];
        const a = isoToEpochSec(from), b = isoToEpochSec(to);
        return [String(Math.min(a, b)), String(Math.max(a, b))];
      }
      const d = valWrap.querySelector('.frow-date')?.value;
      return d ? [String(isoToEpochSec(d))] : [];
    }
    const raw = valWrap.querySelector('.frow-val')?.value.trim() || '';
    return raw ? raw.split(',').map(v => v.trim()).filter(Boolean) : [];
  };
  const commit = () => {
    const list = [...getState().activeFilters];
    list[i] = { columnName: col.value.trim(), dataType: typeSel.value, opKey: op.value, values: readValues() };
    setState({ activeFilters: list });
  };

  col.addEventListener('change', commit);
  // Changing type or operator swaps the operator list / value widget, so re-render this row in place.
  typeSel.addEventListener('change', () => { renderOps(); renderValue(); commit(); });
  op.addEventListener('change', () => { renderValue(); commit(); });
  del.addEventListener('click', () => {
    const removed = getState().activeFilters[i];
    const list = [...getState().activeFilters]; list.splice(i, 1); setState({ activeFilters: list });
    // Removing a row must actually clear it on the board. UpdateRuntimeFilters appends, so send an
    // explicit empty-values entry for that column — but only if it was applied and no remaining row
    // still uses it (otherwise we'd wipe a filter the user still wants).
    const stillUsed = list.some(f => f.columnName === removed?.columnName);
    if (currentEmbed && removed?.columnName && appliedRuntimeCols.has(removed.columnName) && !stillUsed) {
      try {
        currentEmbed.trigger(HostEvent.UpdateRuntimeFilters, [{ columnName: removed.columnName, operator: RuntimeFilterOp.EQ, values: [] }]);
        appliedRuntimeCols.delete(removed.columnName);
        logEvent('HostEvent', `UpdateRuntimeFilters: cleared ${removed.columnName}`);
      } catch (e) { logEvent('HostEvent', `✗ clear ${removed.columnName}: ${e.message}`); }
    }
    renderInspector();
    refreshCode();
  });

  renderOps();
  renderValue();
  // Card layout (see .frow--typed): line 1 = column + ✕ · line 2 = type | operator · line 3 = value widget.
  const head = el('div', 'frow-head'); head.append(col, del);
  const controls = el('div', 'frow-controls'); controls.append(typeSel, op);
  r.append(head, controls, valWrap);
  return r;
}

// — Runtime parameters (re-render) —
function sectionParams(s) {
  const c = el('div', 'sec-body');
  const rows = el('div', 'rows');
  s.runtimeParameters.forEach((p, i) => {
    const r = el('div', 'frow');
    const name = el('input', 'inp inp-sm'); name.placeholder = 'name'; name.value = p.name;
    const val = el('input', 'inp inp-sm'); val.placeholder = 'value'; val.value = p.value;
    const del = el('button', 'frow-x', '✕');
    const commit = () => { const list = [...getState().runtimeParameters]; list[i] = { name: name.value.trim(), value: val.value.trim() }; setState({ runtimeParameters: list }); };
    name.addEventListener('change', commit); val.addEventListener('change', commit);
    del.addEventListener('click', () => { const list = [...getState().runtimeParameters]; list.splice(i, 1); setState({ runtimeParameters: list }); renderInspector(); render(); });
    r.append(name, val, del); rows.appendChild(r);
  });
  c.appendChild(rows);
  const add = el('button', 'sec-add', '+ Add parameter');
  add.addEventListener('click', () => { setState({ runtimeParameters: [...getState().runtimeParameters, { name: '', value: '' }] }); renderInspector(); });
  const apply = el('button', 'sec-apply', 'Apply — re-render');
  apply.addEventListener('click', () => render());
  c.append(add, apply);
  return accordion('Runtime parameters', s.runtimeParameters.length, c);
}

// — Custom actions —
function sectionCustomActions(s) {
  const c = el('div', 'sec-body');
  const label = textField('Button label', '', null, 'Send to CRM'); const labelInp = label.querySelector('input');
  const typeF = el('div', 'fld'); typeF.appendChild(el('label', 'fld-lbl', 'Type'));
  const typeSel = el('select', 'inp'); typeSel.innerHTML = `<option value="callback">Callback (capture payload)</option><option value="url">URL (open with row data)</option><option value="writeback">Write-back (POST /api/writeback)</option><option value="drill">Drill-down (re-render at detail board)</option>`;
  typeF.appendChild(typeSel);
  const posF = el('div', 'fld'); posF.appendChild(el('label', 'fld-lbl', 'Position'));
  const posSel = el('select', 'inp'); posSel.innerHTML = `<option value="PRIMARY">Primary button (toolbar)</option><option value="MENU">More menu (⋮)</option><option value="CONTEXTMENU">Right-click context menu</option>`;
  posF.appendChild(posSel);
  const tgtF = el('div', 'fld'); tgtF.appendChild(el('label', 'fld-lbl', 'Target'));
  const tgtSel = el('select', 'inp'); tgtSel.innerHTML = `<option value="LIVEBOARD">Liveboard</option><option value="VIZ">Visualization</option><option value="ANSWER">Answer</option><option value="SPOTTER">Spotter</option>`;
  tgtF.appendChild(tgtSel);
  tgtF.appendChild(el('div', 'fld-hint', 'Where the action attaches. CONTEXTMENU + VIZ fires per data point; PRIMARY + LIVEBOARD shows a toolbar button.'));
  // URL template — only meaningful for the "url" type, so it's revealed when that's selected.
  const urlF = el('div', 'fld'); urlF.appendChild(el('label', 'fld-lbl', 'URL template'));
  const urlInp = el('input', 'inp'); urlInp.type = 'text';
  urlInp.placeholder = 'https://crm.example.com/lookup?id={{Customer ID}}';
  urlF.appendChild(urlInp);
  urlF.appendChild(el('div', 'fld-hint', 'Opened when the action fires. Use {{Column Name}} placeholders to inject values from the clicked row. Must be a plain http(s) URL.'));
  // Drill target — only meaningful for the "drill" type. The detail liveboard re-renders in
  // place carrying the parent filter bar + the clicked point's attributes (Q4).
  const drillF = el('div', 'fld'); drillF.appendChild(el('label', 'fld-lbl', 'Drill-down liveboard GUID'));
  const drillInp = el('input', 'inp'); drillInp.type = 'text';
  drillInp.placeholder = 'curated-detail-liveboard-guid';
  drillF.appendChild(drillInp);
  drillF.appendChild(el('div', 'fld-hint', 'Best with Position = Right-click context menu + Target = Visualization. On click, this board re-renders with the parent’s filters + the clicked value, and a ← Back bar appears.'));
  // When a chip is being edited, prefill the form with its current values.
  const editing = editingActionId ? s.customActions.find(a => a.id === editingActionId) : null;
  if (editing) {
    labelInp.value = editing.label;
    typeSel.value = editing.type || 'callback';
    posSel.value = editing.pos || 'PRIMARY';
    tgtSel.value = editing.target || 'LIVEBOARD';
    urlInp.value = editing.urlTemplate || '';
    drillInp.value = editing.drillLiveboardId || '';
  }
  const syncTypeFields = () => { urlF.hidden = typeSel.value !== 'url'; drillF.hidden = typeSel.value !== 'drill'; };
  syncTypeFields();
  typeSel.addEventListener('change', syncTypeFields);
  c.append(label, typeF, posF, tgtF, urlF, drillF);

  const add = el('button', 'sec-apply', editing ? '✓ Save changes & re-render' : '+ Add action & re-render');
  add.addEventListener('click', () => {
    const lbl = labelInp.value.trim(); if (!lbl) { toast('Enter a label first.'); return; }
    // Keep the original id while editing so the click-handler registry stays valid.
    const rawId = lbl.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
    const id = editing ? editing.id : (rawId || `action-${Date.now()}`);
    if (!editing && getState().customActions.find(a => a.id === id)) { toast('An action with this label already exists.'); return; }
    const type = typeSel.value;
    const urlTemplate = type === 'url' ? urlInp.value.trim() : '';
    if (type === 'url' && !urlTemplate) { toast('Enter a URL template for a URL action.'); return; }
    // Defence in depth — reject a hostile scheme at entry. Only the template's own literal scheme
    // is checked: a placeholder may legitimately supply the authority (`https://{{Domain}}`), and a
    // scheme-less/relative template is resolved at click time. The click handler re-checks the
    // fully substituted URL — that guard is the real trust boundary; shared links bypass this form.
    const litScheme = /^\s*([a-z][a-z0-9+.-]*):/i.exec(urlTemplate);
    if (type === 'url' && litScheme && !/^https?$/i.test(litScheme[1])) {
      toast('URL template must be a plain http(s) URL.'); return;
    }
    const drillLiveboardId = type === 'drill' ? drillInp.value.trim() : '';
    if (type === 'drill' && !drillLiveboardId) { toast('Enter the drill-down liveboard GUID.'); return; }
    customActionRegistry[id] = { type, label: lbl, urlTemplate, drillLiveboardId };
    const entry = { id, label: lbl, pos: posSel.value, target: tgtSel.value, type, urlTemplate, drillLiveboardId };
    const list = [...getState().customActions];
    const idx = list.findIndex(a => a.id === id);
    if (idx >= 0) list[idx] = entry; else list.push(entry);   // replace in place when editing, else append
    editingActionId = null;
    setState({ customActions: list });
    renderInspector(); render();
  });
  c.appendChild(add);
  if (editing) {
    const cancel = el('button', 'sec-apply ghost', 'Cancel edit');
    cancel.addEventListener('click', () => { editingActionId = null; renderInspector(); });
    c.appendChild(cancel);
  }

  if (s.customActions.length) {
    c.appendChild(el('div', 'fld-hint', 'Click a chip to edit it · ✕ to remove. Format: label · type · position/target.'));
    const chips = el('div', 'chips');
    s.customActions.forEach((a, i) => {
      const active = a.id === editingActionId;
      const chip = el('span', `chip${active ? ' chip-active' : ''}`);
      // textContent — a.label can arrive from a shared link and must not be parsed as HTML.
      chip.textContent = `${a.label} · ${a.type} · ${a.pos || 'PRIMARY'}/${a.target || 'LIVEBOARD'}`;
      chip.style.cursor = 'pointer';
      chip.addEventListener('click', (ev) => { if (ev.target.classList.contains('chip-x')) return; editingActionId = a.id; renderInspector(); });
      const x = el('button', 'chip-x', '✕'); x.setAttribute('aria-label', `Remove ${a.label}`);
      x.addEventListener('click', (ev) => { ev.stopPropagation(); const list = [...getState().customActions]; list.splice(i, 1); if (editingActionId === a.id) editingActionId = null; setState({ customActions: list }); renderInspector(); render(); });
      chip.appendChild(x); chips.appendChild(chip);
    });
    c.appendChild(chips);
  }
  return accordion('Custom actions', s.customActions.length, c);
}

// — Host events —
function sectionHostEvents(s) {
  const c = el('div', 'sec-body');
  c.appendChild(el('div', 'sec-note', 'Drive the live embed from the host page.'));
  const mk = (label, ph, fn) => {
    const r = el('div', 'frow');
    const i = el('input', 'inp inp-sm'); i.placeholder = ph;
    const b = el('button', 'frow-go', '→'); b.title = label;
    b.addEventListener('click', () => fn(i.value.trim()));
    r.append(i, b); return { r, i };
  };
  c.appendChild(mk('HostEvent.Search', 'search query', q => { if (q) trigger(HostEvent.Search, { searchQuery: q }, `Search "${q}"`); }).r);
  c.appendChild(mk('HostEvent.Navigate', 'navigate path / GUID', p => { if (p) trigger(HostEvent.Navigate, p, `Navigate ${p}`); }).r);
  c.appendChild(mk('HostEvent.SetVisibleVizs', 'viz GUIDs, comma-sep', v => { if (v) trigger(HostEvent.SetVisibleVizs, v.split(',').map(x => x.trim()), 'SetVisibleVizs'); }).r);
  const reload = el('button', 'sec-apply', '⟳ Reload embed');
  reload.addEventListener('click', () => trigger(HostEvent.Reload, undefined, 'Reload'));
  c.appendChild(reload);
  return accordion('Host events', '', c);
}
function trigger(evt, payload, label) {
  if (!currentEmbed) { toast('No embed active. Render one first.'); return; }
  try { currentEmbed.trigger(evt, payload); logEvent('HostEvent', label); }
  catch (e) { logEvent('HostEvent', `✗ ${label}: ${e.message}`); }
}

// ═══ AI INSIGHTS (headless REST) — custom panel, no iframe ═════════════════════
// A "build your own panel" demo of ThoughtSpot's Spotter REST API: suggest analytical
// questions for a data source (/ai/relevant-questions/) and generate single answers
// (/ai/answer/create), rendering the results as our own DOM cards instead of an embed.

// Inspector controls for the AI Insights section.
function sectionAiControls(s) {
  const c = el('div', 'sec-body');
  c.appendChild(el('div', 'sec-note', 'Insights auto-generate via Spotter REST when you open this section — no question needed. Results render in a custom panel (no iframe). Needs Spotter enabled + the CAN_USE_SPOTTER privilege (Beta endpoints).'));
  const f = el('div', 'fld');
  f.appendChild(el('label', 'fld-lbl', 'Insights to generate (max)'));
  const inp = el('input', 'inp'); inp.type = 'number'; inp.min = '1'; inp.max = '10'; inp.value = String(aiLimit);
  inp.addEventListener('change', () => { aiLimit = Math.min(10, Math.max(1, Number(inp.value) || 5)); inp.value = String(aiLimit); });
  f.appendChild(inp);
  f.appendChild(el('div', 'fld-hint', 'limit_relevant_questions — how many insights to auto-generate. Change, then ↻ Regenerate in the panel.'));
  c.appendChild(f);
  return accordion('AI options', '', c, true);
}

// ── Spotter Chat (MCP) ───────────────────────────────────────────────────────
// A custom chat UI over ThoughtSpot's Spotter 3 MCP server. The browser never talks
// to the MCP proxy directly — /api/spotter-mcp/chat relays it (server-side token) and
// streams SSE back — forwarding OUR bearer, so the relay never mints and no token → 401.
let spotterMcpPanel = null;

function destroySpotterMcp() {
  if (!spotterMcpPanel) return;
  try { spotterMcpPanel.destroy(); } catch (_) {}
  spotterMcpPanel = null;
}

// ── Sample questions ─────────────────────────────────────────────────────────────────────────
// One list (state.sampleQs) feeds three surfaces: host-drawn question cards over the Spotter AI landing,
// custom questions inside ThoughtSpot's own starter-prompt pills, and the Spotter Chat (MCP) empty-state
// hints. source 'auto' = ThoughtSpot's suggestions for the model (REST /ai/relevant-questions/), cached
// per host|model; 'custom' = the user's own lines. All question text reaches the DOM via textContent.
const sqAuto = new Map(); // `${host}|${modelId}` → Promise<string[]> (kept even on failure: one try per model)
const SQ_DEFAULT_TITLE = 'Where do we start?';

/** Promise of the questions for the current setup ([] when there are none / not connected). */
function sqQuestions(s) {
  const q = s.sampleQs;
  if (q.source === 'custom') return Promise.resolve(q.items);
  if (!s.host || !s.worksheetId || !connected) return Promise.resolve([]);
  const key = `${s.host}|${s.worksheetId}`;
  if (!sqAuto.has(key)) {
    logEvent('REST', 'POST /ai/relevant-questions/ (sample questions)');
    sqAuto.set(key, Discovery.aiRelevantQuestions(s.host, {
      query: 'What are the most useful questions to ask about this data?', worksheetIds: [s.worksheetId], limit: 4,
    }).then(r => {
      logEvent('REST', `/ai/relevant-questions/ → ${r.ok ? `${r.questions.length} question(s)` : 'HTTP ' + (r.status || 'error')}`);
      if (!r.ok) { sqAuto.delete(key); return []; } // let a later render retry a failed call
      return r.questions.map(x => (typeof x?.query === 'string' ? x.query.trim() : '')).filter(Boolean).slice(0, 4);
    }));
  }
  return sqAuto.get(key);
}

/** Custom questions to put in ThoughtSpot's native pills — only the user's own list, never 'auto'
 *  (the pills already show ThoughtSpot's generated questions without any config). */
function sqPillQuestions(s) {
  const q = s.sampleQs;
  return s.section === 'spotter' && q?.pills && q.source === 'custom' ? q.items : [];
}

let sqCardsGen = 0; // guards a slow auto fetch from painting into a newer render's cards
function sqCardsShow(s) {
  document.getElementById('sq-cards')?.remove();
  if (s.section !== 'spotter' || !s.sampleQs?.cards) return;
  const gen = ++sqCardsGen;
  const wrap = el('div', 'sq-cards'); wrap.id = 'sq-cards';
  const inner = el('div', 'sq-inner');
  const title = el('h2', 'sq-title'); title.textContent = s.sampleQs.title || SQ_DEFAULT_TITLE;
  const ws = (discovered.worksheets || []).find(w => w.id === s.worksheetId);
  const sub = el('div', 'sq-sub');
  sub.textContent = ws ? `Pick a question about ${ws.name}, or ask your own.` : 'Pick a question, or ask your own.';
  const list = el('div', 'sq-list');
  const wait = el('div', 'sq-note'); wait.textContent = 'Loading suggested questions…';
  list.appendChild(wait);
  const own = el('button', 'sq-own'); own.type = 'button'; own.textContent = 'Ask my own question';
  own.addEventListener('click', () => { wrap.remove(); logEvent('Info', 'Question cards dismissed'); });
  inner.append(title, sub, list, own);
  wrap.appendChild(inner);
  $('#embed-area').appendChild(wrap);
  sqQuestions(s).then(qs => {
    if (gen !== sqCardsGen) return;
    list.textContent = '';
    if (!qs.length) {
      const none = el('div', 'sq-note');
      none.textContent = s.sampleQs.source === 'custom'
        ? 'No questions yet. Add your own under Sample questions in the panel.'
        : 'ThoughtSpot suggested no questions for this model. Switch Sample questions to “My own questions”.';
      list.appendChild(none);
      return;
    }
    for (const q of qs) {
      const b = el('button', 'sq-card'); b.type = 'button'; b.textContent = q;
      b.addEventListener('click', () => sqAsk(q));
      list.appendChild(b);
    }
  });
}

/** A card click: drop the cards and run the question in the live Spotter embed. */
function sqAsk(q) {
  document.getElementById('sq-cards')?.remove();
  if (!currentEmbed) return;
  Promise.resolve()
    .then(() => currentEmbed.trigger(HostEvent.SpotterSearch, { query: q, executeSearch: true }))
    .then(() => logEvent('HostEvent', `SpotterSearch: "${q}"`), e => logEvent('HostEvent', `✗ SpotterSearch: ${e?.message || e}`));
}

function sqCardsCodeLines(s) {
  const custom = s.sampleQs.source === 'custom';
  const L = ['', '// ── Sample-question cards over the Spotter landing (your own UI) ──────────────────'];
  if (custom) L.push(`const questions = ${JSON.stringify(s.sampleQs.items)};`);
  else {
    L.push('// ThoughtSpot\'s suggestions for the model: POST /api/rest/2.0/ai/relevant-questions/');
    L.push(`const res = await fetch(${JSON.stringify((s.host || 'https://your-instance.thoughtspot.cloud') + '/api/rest/2.0/ai/relevant-questions/')}, {`);
    L.push('  // token = the bearer your server minted for this user (the same one the embed signs in with)');
    L.push('  method: \'POST\', headers: { \'Content-Type\': \'application/json\', Authorization: `Bearer ${token}` },');
    L.push(`  body: JSON.stringify({ query: 'What are the most useful questions to ask about this data?', metadata_context: { data_source_identifiers: [${JSON.stringify(s.worksheetId)}] }, limit_relevant_questions: 4 }),`);
    L.push('});');
    L.push('const questions = ((await res.json()).relevant_questions || []).map(q => q.query);');
  }
  L.push('// Draw a card per question over the embed; a click hides the cards and asks Spotter:');
  L.push('function askSpotter(question) {');
  L.push('  document.getElementById(\'question-cards\').hidden = true;');
  L.push('  embed.trigger(HostEvent.SpotterSearch, { query: question, executeSearch: true });');
  L.push('}');
  return L;
}

/** Inspector section — Spotter AI (cards / pills / list) and Spotter Chat MCP (list only). */
function sectionSampleQs(s) {
  const q = s.sampleQs;
  const mcp = s.section === 'spotter-chat';
  const c = el('div', 'sec-body');
  const set = (patch) => { setState({ sampleQs: { ...getState().sampleQs, ...patch } }); renderInspector(); render(); };
  const note = (txt) => { const n = el('div', 'sec-note'); n.textContent = txt; return n; };
  if (mcp) {
    c.appendChild(note('The question buttons shown in the empty chat before the first question. A click asks it.'));
  } else {
    c.appendChild(toggleField('Question cards on landing', q.cards, v => set({ cards: v }),
      'Your own UI: a greeting and up to 4 question cards drawn OVER the embed, like the SpotterCode panel. A click hides them and runs the question with HostEvent.SpotterSearch. “Ask my own question” dismisses them. Works with every Spotter UI.'));
    if (q.cards) c.appendChild(textField('Greeting', q.title, v => set({ title: v.slice(0, 120) }), SQ_DEFAULT_TITLE));
  }
  c.appendChild(enumSelect('Questions', q.source, [
    { value: 'auto', label: 'Suggested by ThoughtSpot' },
    { value: 'custom', label: 'My own questions' },
  ], v => set({ source: v }),
  'Suggested = POST /ai/relevant-questions/ for the selected model (ThoughtSpot’s AI picks 4). My own = the list below, saved in the share link.'));
  if (q.source === 'custom') {
    const lbl = el('label', 'fld-lbl'); lbl.textContent = 'One question per line (up to 8)';
    const ta = document.createElement('textarea');
    ta.className = 'inp sq-ta'; ta.rows = 5; ta.dataset.focusKey = 'sq-items';
    ta.placeholder = 'What were total sales last year?\nTop 10 products by revenue';
    ta.value = q.items.join('\n');
    ta.addEventListener('change', () => set({ items: ta.value.split('\n').map(x => x.trim().slice(0, 200)).filter(Boolean).slice(0, 8) }));
    c.append(lbl, ta);
    if (!mcp) {
      c.appendChild(toggleField('Also put them in ThoughtSpot’s pills', q.pills, v => set({ pills: v }),
        'spotterChatConfig.starterPrompts.quick.questions — your questions replace ThoughtSpot’s under its own “Search” pill (first 4 shown). Turns starter prompts on. Only the Spotter 3 chat interface or the new Spotter experience draws the pills. Needs SDK 1.53.0+ / cluster 26.10.0.cl+.'));
    }
  } else {
    const prev = el('div', 'sq-preview');
    prev.appendChild(note(mcp && !s.worksheetId ? 'Pin a data source above to get ThoughtSpot’s suggestions; with Auto, generic starters show.'
      : !connected ? 'Connect to load ThoughtSpot’s suggestions.' : 'Loading suggestions…'));
    c.appendChild(prev);
    if (connected && s.worksheetId) sqQuestions(s).then(qs => {
      prev.textContent = '';
      if (!qs.length) { prev.appendChild(note('ThoughtSpot suggested none for this model.')); return; }
      const ul = el('ul', 'sq-prev-list');
      for (const t of qs) { const li = el('li'); li.textContent = t; ul.appendChild(li); }
      prev.appendChild(ul);
    });
  }
  const active = mcp ? (q.source === 'custom' ? 1 : 0) : (q.cards ? 1 : 0) + (sqPillQuestions(s).length ? 1 : 0);
  return accordion('Sample questions', active || '', c);
}

/**
 * The bearer the MCP relay runs as — OUR credential, resolved fresh per turn:
 *   • Trusted auth → the token we already minted and handed to the SDK.
 *   • Browser session → the token behind the cookie session (getCurrentUserToken,
 *     9.4.0.cl+); it introspects the session rather than minting anything new.
 */
async function resolveTsBearer() {
  const s = getState();
  const held = Discovery.getBearerToken();
  if (held) return { ok: true, token: held };
  if (!s.host) return { ok: false, error: 'Connect to ThoughtSpot first — this chat runs as you.' };

  const r = await Discovery.sessionToken(s.host);
  if (r.ok) return { ok: true, token: r.token };
  return {
    ok: false,
    error: `Couldn't read a bearer from your ThoughtSpot session (${r.error}). `
      + 'Needs 9.4.0.cl+ for /auth/session/token — or connect with “Auth: Trusted token” instead.',
  };
}

function mountSpotterMcp(s) {
  destroySpotterMcp();
  const ws = (discovered.worksheets || []).find(w => w.id === s.worksheetId);
  spotterMcpPanel = renderSpotterMcpChat($('#ts-embed-container'), {
    apiBase: API_BASE,
    tsHost: s.host || '',
    dataSourceId: s.worksheetId || '',
    sourceName: ws ? ws.name : '',
    ...mcpPrefs,
    sampleQuestions: sqQuestions(s),
    getToken: resolveTsBearer,
    // Drive the SDK Lifecycle tab from the panel's own log lines: this section has
    // no iframe handshake, so without this the flow steps never leave "pending".
    onEvent: (kind, msg) => {
      logEvent(kind, msg);
      if (kind !== 'MCP') return;
      const m = String(msg);
      if (m.startsWith('auto frame renderer unavailable')) flowFailAt('init');
      else if (m.startsWith('POST /api/spotter-mcp/chat')) mcpFlowRestart();
      else if (m.startsWith('new analysis session')) mcpFlowMark('send');
      else if (m.startsWith('streaming session updates')) mcpFlowMark('poll');
      else if (m.startsWith('answer:') || m === 'turn complete') mcpFlowMark('render');
    },
  });
}

// Build + mount the panel into #ts-embed-container (replacing any prior embed/panel).
// Insights AUTO-GENERATE on landing — no question typing required.
function renderAiInsights(s) {
  const host = s.host;
  const container = $('#ts-embed-container');
  container.innerHTML = '';
  const ws = (discovered.worksheets || []).find(w => w.id === s.worksheetId);
  const wsName = ws ? ws.name : s.worksheetId;

  const panel = el('div', 'aip'); panel.id = 'ai-insights-panel';

  const head = el('div', 'aip-head');
  head.appendChild(el('div', 'aip-title', '✨ AI Insights'));
  const sub = el('div', 'aip-sub');
  sub.textContent = `Auto-generated by Spotter (REST) for: ${wsName}`;
  head.appendChild(sub);
  panel.appendChild(head);

  const ask = el('div', 'aip-ask');
  const input = el('input', 'inp aip-input');
  input.type = 'text';
  input.placeholder = 'Ask a follow-up — e.g. "Top 5 products by sales last quarter"';
  input.value = aiQuery;
  const askBtn = el('button', 'sec-apply aip-go'); askBtn.textContent = 'Ask';
  const regenBtn = el('button', 'sec-add aip-suggest'); regenBtn.textContent = '↻ Regenerate';
  ask.append(input, askBtn, regenBtn);
  panel.appendChild(ask);

  // Narrative status line — the "what's going on" text shown above the insight cards.
  const status = el('div', 'aip-status'); panel.appendChild(status);
  const results = el('div', 'aip-results'); panel.appendChild(results);
  container.appendChild(panel);

  const setStatus = (t) => { status.textContent = t; };
  const setBusy = (b) => { aiBusy = b; askBtn.disabled = b; regenBtn.disabled = b; };

  // Manual follow-up question → prepend a fully-rendered insight card (answer + inline data).
  const runAnswer = async (query) => {
    if (!query) { toast('Type a question first.'); return; }
    if (aiBusy) return;
    aiQuery = query; input.value = query;
    setBusy(true);
    const card = aiInsightCard(query);
    results.insertBefore(card.el, results.firstChild);
    const item = { query, answer: null, data: null, error: null, dataError: null };
    await loadInsight(host, s.worksheetId, item);
    card.fill(item);
    setBusy(false);
  };

  // Auto-generate insights for the data source. Runs on landing; result cached per worksheet.
  const runAutoInsights = async () => {
    if (aiBusy) return;
    setBusy(true);
    results.innerHTML = '';
    setStatus(`✨ Analyzing “${wsName}” — asking Spotter what stands out…`);
    logEvent('REST', 'POST /ai/relevant-questions/ (auto)');
    const r = await Discovery.aiRelevantQuestions(host, {
      query: 'Summarize the most important insights, trends, and outliers in this data.',
      worksheetIds: [s.worksheetId], limit: aiLimit,
    });
    logEvent('REST', `/ai/relevant-questions/ → ${r.ok ? 'ok' : 'HTTP ' + (r.status || 'error')}`);
    if (!r.ok) { setStatus('Couldn’t generate insights:'); results.appendChild(aiErrorCard('✨ AI Insights', r.error)); setBusy(false); return; }
    if (!r.questions.length) { setStatus(''); results.appendChild(aiErrorCard('✨ AI Insights', 'Spotter returned no insights for this data source. Try a different Worksheet/Model.')); setBusy(false); return; }
    const n = r.questions.length;
    setStatus(`✨ Here’s what Spotter surfaced for “${wsName}” — ${n} insight${n > 1 ? 's' : ''}. Data shown inline; open any one in Spotter for the full interactive chart.`);
    // Render a card per insight immediately, then fill each (answer + data) in parallel.
    const items = r.questions.map(qq => ({ query: qq.query, answer: null, data: null, error: null, dataError: null }));
    const cards = items.map(it => { const card = aiInsightCard(it.query); results.appendChild(card.el); return card; });
    await Promise.all(items.map(async (it, i) => { await loadInsight(host, s.worksheetId, it); cards[i].fill(it); }));
    aiInsightsCache[s.worksheetId] = { wsName, items };
    setBusy(false);
  };

  askBtn.addEventListener('click', () => runAnswer(input.value.trim()));
  input.addEventListener('keydown', e => { if (e.key === 'Enter') runAnswer(input.value.trim()); });
  input.addEventListener('input', () => { aiQuery = input.value; });
  regenBtn.addEventListener('click', () => { delete aiInsightsCache[s.worksheetId]; runAutoInsights(); });

  // Land → show cached insights instantly, or auto-generate them now (no click needed).
  const cached = aiInsightsCache[s.worksheetId];
  if (cached) {
    const n = cached.items.length;
    setStatus(`✨ Here’s what Spotter surfaced for “${cached.wsName}” — ${n} insight${n > 1 ? 's' : ''}. Ask a follow-up below, or ↻ Regenerate.`);
    cached.items.forEach(it => { const card = aiInsightCard(it.query); results.appendChild(card.el); card.fill(it); });
  } else {
    runAutoInsights();
  }
}

// — AI Insights card builders (all dynamic text via textContent: TS payloads are untrusted) —

// Resolve one insight: Spotter answer (NL → tokens) → actual data rows (searchdata). Mutates item.
async function loadInsight(host, worksheetId, item) {
  const a = await Discovery.aiSingleAnswer(host, { query: item.query, metadataIdentifier: worksheetId });
  logEvent('REST', `/ai/answer/create → ${a.ok ? 'ok' : 'HTTP ' + (a.status || 'error')}`);
  if (!a.ok) { item.error = a.error; return item; }
  item.answer = a.answer;
  // Materialize the resolved tokens into real data rows so the insight shows inline.
  const tokens = a.answer.tokens || a.answer.display_tokens || '';
  if (tokens) {
    const d = await Discovery.aiSearchData(host, { queryString: tokens, worksheetId, recordSize: 10 });
    logEvent('REST', `/searchdata → ${d.ok ? `${d.returned} rows` : 'HTTP ' + (d.status || 'error')}`);
    if (d.ok) item.data = d; else item.dataError = d.error;
  }
  return item;
}

function aiErrorCard(title, msg) {
  const c = el('div', 'aip-card aip-card--err');
  const q = el('div', 'aip-card-q'); q.textContent = title;
  const m = el('div', 'aip-card-errmsg'); m.textContent = msg;
  c.append(q, m);
  return c;
}

// Compact data table from a searchdata result. COMPACT rows are arrays aligned to column_names;
// fall back to object lookup just in case the instance returns FULL-shaped rows.
function aiDataTable(data) {
  const wrap = el('div', 'aip-table-wrap');
  const table = el('table', 'aip-table');
  const thead = el('thead'); const htr = el('tr');
  data.columns.forEach(name => { const th = el('th'); th.textContent = name; htr.appendChild(th); });
  thead.appendChild(htr); table.appendChild(thead);
  const tbody = el('tbody');
  data.rows.slice(0, 10).forEach(row => {
    const tr = el('tr');
    data.columns.forEach((name, i) => {
      const td = el('td');
      const v = Array.isArray(row) ? row[i] : (row && typeof row === 'object' ? row[name] : row);
      td.textContent = (v === null || v === undefined || v === '') ? '—' : String(v);
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  table.appendChild(tbody); wrap.appendChild(table);
  return wrap;
}

// Progressive insight card: shows the question immediately, then fills the resolved query +
// an inline data table (with Open-in-Spotter as a secondary action for the full chart).
function aiInsightCard(query) {
  const c = el('div', 'aip-card aip-insight');
  const q = el('div', 'aip-card-q'); q.textContent = query;
  const body = el('div', 'aip-insight-body');
  const load = el('div', 'aip-loading');
  load.append(el('span', 'st-spinner aip-spin'), document.createTextNode(' Generating…'));
  body.appendChild(load);
  c.append(q, body);
  return {
    el: c,
    fill(item) {
      body.innerHTML = '';
      if (item.error) { const m = el('div', 'aip-card-errmsg'); m.textContent = item.error; body.appendChild(m); return; }
      const ans = item.answer || {};
      const resolved = ans.display_tokens || ans.tokens || '';
      if (resolved) {
        const tok = el('div', 'aip-tokens'); tok.textContent = resolved; body.appendChild(tok);
      }
      if (item.data && item.data.columns.length && item.data.rows.length) {
        body.appendChild(aiDataTable(item.data));
        const shown = Math.min(10, item.data.rows.length);
        const foot = el('div', 'aip-table-foot');
        foot.textContent = item.data.totalRows > shown ? `Showing ${shown} of ${item.data.totalRows} rows` : `${shown} row${shown === 1 ? '' : 's'}`;
        body.appendChild(foot);
      } else if (item.dataError) {
        const note = el('div', 'aip-table-foot'); note.textContent = `Inline data unavailable (${item.dataError}). Open in Spotter for the chart.`;
        body.appendChild(note);
      }
      const open = el('button', 'sec-add aip-open'); open.textContent = 'Open in Spotter ↗';
      open.addEventListener('click', () => { pendingSpotterQuery = item.query; setActive('spotter'); });
      body.appendChild(open);
    },
  };
}

// — Custom styles —
// Candidates from the last "element HTML" paste — module-level so the picker panel survives
// the full inspector re-render that follows every setState (same pattern as pendingSpotterQuery).
let styCandidates = null;
// Which candidate selector is currently chosen in the picker (survives re-renders too).
let candSelected = null;

function sectionStyles(s) {
  const c = el('div', 'sec-body');
  c.appendChild(infoHint(
    'Variables re-theme the embed; Rules target elements by CSS selector.',
    'Variables re-theme the embed (documented, stable). Rules (rules_UNSTABLE) target elements by CSS selector — powerful, but selectors may shift across TS releases.'));

  // Each area below is its own collapsed-by-default sub-accordion — the section stays scannable
  // and the user expands only the one they need. Open state persists via openAccordions (title-keyed).

  // ── CSS variables ─────────────────────────────────────────────────────
  const varsBody = el('div', 'sec-body');
  // Theme Builder — build a theme visually in ThoughtSpot, then paste the variables back here.
  const tbLink = el('a', 'sty-tb-link');
  tbLink.href = 'https://try-everywhere.thoughtspot.cloud/v2/#/everywhere/playground/theme-builder';
  tbLink.target = '_blank'; tbLink.rel = 'noopener noreferrer';
  tbLink.innerHTML = '<span>🎨 Open ThoughtSpot Theme Builder</span><span class="sty-tb-arrow">↗</span>';
  varsBody.appendChild(tbLink);
  varsBody.appendChild(el('div', 'fld-hint', 'Design a theme visually there, then paste its generated variables or CSS into the box below.'));
  // Variables — with autocomplete over the documented --ts-var catalog
  const dl = el('datalist'); dl.id = 'ts-var-list';
  TS_VAR_ALL.forEach(name => { const o = el('option'); o.value = name; dl.appendChild(o); });
  varsBody.appendChild(dl);
  const vars = el('div', 'rows');
  Object.entries(s.styles.variables).forEach(([k, v]) => vars.appendChild(kvRow(k, v, 'variables')));
  varsBody.appendChild(vars);
  const addVar = el('button', 'sec-add', '+ Add variable');
  addVar.addEventListener('click', () => { const st = { ...getState().styles }; st.variables = { ...st.variables, '': '' }; setState({ styles: st }); renderInspector(); });
  varsBody.appendChild(addVar);
  c.appendChild(accordion('CSS variables', Object.keys(s.styles.variables).length, varsBody));

  // ── CSS rules (rules_UNSTABLE) ────────────────────────────────────────
  const rulesBody = el('div', 'sec-body');
  // Element rules — ONE smart input; the kind of paste is auto-detected.
  const pasteWrap = el('div', 'fld');
  const pasteHint = infoHint(
    'Paste CSS, a rules object, DevTools element HTML, or styles JSON — auto-detected.',
    'One box, four inputs — paste any of: a CSS block, a rules_UNSTABLE object, element HTML from DevTools (right-click → Copy → Copy element), or an exported styles JSON. Auto-detected.');
  const pasteArea = el('textarea', 'inp');
  pasteArea.placeholder = '.selector { display: none !important; }\nrules_UNSTABLE: { \'[class*="…"]\': { … } }\n<button class="…">…</button>\n{ "variables": { … }, "rules": { … } }';
  pasteArea.style.cssText = 'height:92px;resize:vertical;font-family:var(--mono);font-size:11px;padding:7px 10px;';
  const pasteBtn = el('button', 'sec-add', '→ Add');
  pasteBtn.style.marginTop = '4px';
  pasteBtn.addEventListener('click', () => {
    const raw = pasteArea.value.trim();
    if (!raw) { toast('Paste CSS, a rules object, element HTML, or styles JSON first.'); return; }
    const res = detectPaste(raw);
    if (res.error) { toast(`Could not parse (${res.kind}): ${res.error}`, 'error'); return; }
    if (res.kind === 'html') {
      if (!res.candidates.length) { toast('No usable selector found in that HTML (no data-testid, aria-label, id, or class).', 'error'); return; }
      styCandidates = res.candidates;
      candSelected = null;
      pasteArea.value = '';
      renderInspector();
      return;
    }
    const nVars = Object.keys(res.vars || {}).length, nRules = Object.keys(res.rules || {}).length;
    if (!nVars && !nRules && !res.cssUrl) { toast('Nothing found — include at least one rule, variable, or cssUrl.', 'error'); return; }
    const st = { ...getState().styles };
    if (nVars) st.variables = { ...st.variables, ...res.vars };
    if (nRules) {
      // Merge per selector (re-pasting a selector adds/overrides its declarations, never wipes them).
      const merged = { ...st.rules };
      Object.entries(res.rules).forEach(([sel, d]) => { merged[sel] = { ...(merged[sel] || {}), ...d }; });
      st.rules = merged;
    }
    if (res.cssUrl) st.cssUrl = res.cssUrl;
    setState({ styles: st });
    pasteArea.value = '';
    renderInspector();
    const bits = [];
    if (nRules) bits.push(`${nRules} rule${nRules > 1 ? 's' : ''}`);
    if (nVars) bits.push(`${nVars} variable${nVars > 1 ? 's' : ''}`);
    if (res.cssUrl) bits.push('stylesheet URL');
    toast(`Added ${bits.join(' + ')}.`, 'success');
  });
  pasteWrap.append(pasteHint, pasteArea, pasteBtn);
  rulesBody.appendChild(pasteWrap);

  if (styCandidates) rulesBody.appendChild(candidatePicker());

  const rules = el('div', 'rows');
  Object.entries(s.styles.rules).forEach(([sel, decls]) => rules.appendChild(ruleRow(sel, decls)));
  rulesBody.appendChild(rules);
  const addRule = el('button', 'sec-add', '+ Add rule');
  addRule.addEventListener('click', () => { const st = { ...getState().styles }; st.rules = { ...st.rules, '': {} }; setState({ styles: st }); renderInspector(); });
  rulesBody.appendChild(addRule);
  c.appendChild(accordion('CSS rules (rules_UNSTABLE)', Object.keys(s.styles.rules).length, rulesBody));

  // ── Text overrides — customizations.content. Sibling of customizations.style above. ──
  const txtBody = el('div', 'sec-body');
  txtBody.appendChild(infoHint(
    'Relabel on-screen UI text in the embed (customizations.content).',
    'Relabel on-screen UI text in the embed (customizations.content). UI-only — this does NOT change exported CSV / XLSX / PDF, which ThoughtSpot renders server-side. Only system text is overridable, not user-created names or titles.'));

  // Discovery aid (first) — reload the embed with exposeTranslationIDs so every label renders as its
  // string ID (<label[String.Id]>). Read the ID for the text you want, add a swap below, toggle off.
  const expose = el('div', 'sty-expose' + (s.styles.exposeIds ? ' sty-expose--on' : ''));
  expose.appendChild(toggleField('Show translation IDs', s.styles.exposeIds, (on) => {
    setState({ styles: { ...getState().styles, exposeIds: on } });
    applyConfig(); render(); renderInspector();
  }, 'Reloads the embed so every label shows as || text [ID] ||. Copy the ID into a swap below, then turn off.'));
  expose.appendChild(el('div', 'fld-hint', s.styles.exposeIds
    ? 'ON — labels now show as || text [ID] ||, e.g. || Edit [EDIT] ||. Copy what\'s inside the [ ] into a swap below, then turn this off.'
    : 'Shows every label as || text [ID] || so you can grab the ID to swap.'));
  txtBody.appendChild(expose);

  // strings — literal, case-sensitive, replaces EVERY matching substring
  txtBody.appendChild(infoHint(
    'Literal swaps (strings): left = exact UI text, right = replacement.',
    'Literal swaps (strings): left = exact UI text, right = replacement. Case-sensitive and global, so order matters — define a longer phrase before the word it contains (e.g. "Pin to Liveboard" before "Liveboard").'));
  const strs = el('div', 'rows');
  Object.entries(s.styles.strings).forEach(([k, v]) => strs.appendChild(strRow(k, v, 'strings', 'Liveboard', 'Dashboard')));
  txtBody.appendChild(strs);
  const addStr = el('button', 'sec-add', '+ Add text swap');
  addStr.addEventListener('click', () => { const st = { ...getState().styles }; st.strings = { ...st.strings, '': '' }; setState({ styles: st }); renderInspector(); });
  txtBody.appendChild(addStr);

  // stringIDs — precise per-ID overrides; win over a literal swap on conflict
  txtBody.appendChild(infoHint(
    'ID-based swaps: left = string ID, right = replacement — wins over a literal swap.',
    'Left = ThoughtSpot string ID, right = your replacement. Turn on "Show translation IDs" above: every label then shows as || text [ID] ||, e.g. || Edit [EDIT] ||. Copy what\'s inside the [ ] into the left field — that\'s the ID.'));
  const sids = el('div', 'rows');
  Object.entries(s.styles.stringIDs).forEach(([k, v]) => sids.appendChild(strRow(k, v, 'stringIDs', 'Facet.objectType.pinboards', 'Dashboards')));
  txtBody.appendChild(sids);
  const addSid = el('button', 'sec-add', '+ Add string ID');
  addSid.addEventListener('click', () => { const st = { ...getState().styles }; st.stringIDs = { ...st.stringIDs, '': '' }; setState({ styles: st }); renderInspector(); });
  txtBody.appendChild(addSid);
  c.appendChild(accordion('Text overrides',
    Object.keys(s.styles.strings).length + Object.keys(s.styles.stringIDs).length + (s.styles.exposeIds ? 1 : 0),
    txtBody));

  // ── Spotter icon — customizations.iconSpriteUrl (a sibling of style), or a CSS-image fallback ──
  const iconBody = el('div', 'sec-body');
  iconBody.appendChild(textField('Icon sprite URL (iconSpriteUrl)', s.styles.iconSpriteUrl, v => {
    // https only — the SDK strips just "https://", so an http:// sprite 403s the whole iframe.
    if (v && !v.startsWith('https://')) { toast('The sprite URL must start with https://', 'error'); renderInspector(); return; }
    setState({ styles: { ...getState().styles, iconSpriteUrl: v } });
  }, 'https://cdn.example.com/icons.svg'));
  iconBody.appendChild(infoHint(
    'An SVG sprite whose &lt;symbol id="rd-icon-spotter"&gt; replaces the Spotter icon everywhere (tile + panel + chat) — the complete option.',
    'An SVG sprite file of &lt;symbol&gt; elements; each symbol id replaces the ThoughtSpot icon with that id — rd-icon-spotter is the Spotter icon on the Liveboard tile hover button and in Spotter chat. Prerequisites: an absolute https URL, served with a CORS header, and its host allowlisted under Develop → Security settings in both CSP connect-src and img-src. Every failure (wrong id, http, no CORS, not allowlisted) is silent — the default icon just stays.'));
  const iconBtns = el('div', 'chips');
  const applyIcon = (patch, msg) => {
    setState({ styles: { ...getState().styles, ...patch } });
    applyConfig(); render(); renderInspector();
    toast(msg, 'success');
  };
  const spriteBtn = (label, title, url) => {
    const b = el('button', 'sec-add', label); b.type = 'button'; b.title = title;
    b.addEventListener('click', () => { // exclusive with the CSS fallback: mixing them looks like a half-done swap
      const rules = { ...getState().styles.rules };
      Object.keys(spotterIconCssRules('')).forEach(sel => delete rules[sel]);
      applyIcon({ iconSpriteUrl: url, rules }, `${label} set — embed reloaded.`);
    });
    return b;
  };
  const sampleBtn = spriteBtn('Sample sprite (docs)', 'ThoughtSpot docs sample sprite on jsDelivr (allowlisted on most clusters)', SPOTTER_SAMPLE_SPRITE);
  const ownBtns = SPOTTER_OWN_SPRITES.map(([label, file, title]) => spriteBtn(label, title, SPOTTER_OWN_BASE + file));
  const cssBtn = el('button', 'sec-add', 'CSS fallback (tile only)'); cssBtn.type = 'button';
  cssBtn.title = 'For a plain image (not a sprite): hides the tile Spotter icon and draws the image via rules_UNSTABLE. Tile only — does not reach the Spotter panel header or chat avatar (use a sprite for those); selectors are unstable across releases.';
  cssBtn.addEventListener('click', () => applyIcon({ iconSpriteUrl: '', rules: { ...getState().styles.rules, ...spotterIconCssRules(SPOTTER_SAMPLE_IMAGE) } },
    'CSS fallback added to CSS rules — swap the url(…) for your image.'));
  const clearBtn = el('button', 'sec-add', 'Clear'); clearBtn.type = 'button';
  clearBtn.addEventListener('click', () => {
    const rules = { ...getState().styles.rules };
    Object.keys(spotterIconCssRules('')).forEach(sel => delete rules[sel]);
    applyIcon({ iconSpriteUrl: '', rules }, 'Spotter icon override cleared.');
  });
  iconBtns.append(sampleBtn, ...ownBtns, cssBtn, clearBtn);
  iconBody.appendChild(iconBtns);
  c.appendChild(accordion('Spotter icon', s.styles.iconSpriteUrl ? 1 : 0, iconBody));
  c.appendChild(errorMessagesAccordion(s));

  // ── Advanced — hosted stylesheet + share/import ───────────────────────
  const advBody = el('div', 'sec-body');
  advBody.appendChild(textField('Stylesheet URL (customCSSUrl)', s.styles.cssUrl, v => {
    const st = { ...getState().styles }; st.cssUrl = v; setState({ styles: st });
  }, 'https://cdn.example.com/ts-theme.css'));
  advBody.appendChild(infoHint(
    'Loads before the inline overrides above (they win on conflict).',
    'Loads before the inline overrides above (they win on conflict). The URL host must be allowlisted under Develop → Security settings → CSP style-src on your TS instance.'));
  const exportBtn = el('button', 'sec-add', '⧉ Copy styles JSON');
  exportBtn.addEventListener('click', async () => {
    const cur = getState().styles;
    const json = JSON.stringify({ variables: cur.variables, rules: cur.rules, ...(cur.cssUrl && { cssUrl: cur.cssUrl }) }, null, 2);
    try { await navigator.clipboard.writeText(json); toast('Styles JSON copied — paste it into the CSS rules box on any setup to import.', 'success'); }
    catch { toast('Clipboard unavailable — copy the customizations block from the SDK Code tab instead.', 'error'); }
  });
  advBody.appendChild(exportBtn);
  c.appendChild(accordion('Advanced', s.styles.cssUrl ? 1 : 0, advBody));

  const apply = el('button', 'sec-apply', 'Apply — reload embed');
  apply.addEventListener('click', () => { applyConfig(); render(); });
  c.appendChild(apply);
  const count = Object.keys(s.styles.variables).length + Object.keys(s.styles.rules).length + (s.styles.cssUrl ? 1 : 0) + (s.styles.iconSpriteUrl ? 1 : 0)
    + Object.keys(s.styles.strings).length + Object.keys(s.styles.stringIDs).length + (s.styles.exposeIds ? 1 : 0);
  return accordion('Custom styles', count + errorOptsCount(s), c);
}

// S74 — "Error messages": the SDK's own error UI. suppressErrorAlerts + loginFailedMessage are
// init() options (re-run via applyConfig); showAlerts is per-embed. All copy is static text.
function errorOptsCount(s) {
  const eo = s.errorOpts || {};
  return (eo.suppressErrorAlerts ? 1 : 0) + (eo.showAlerts === false ? 1 : 0) + (eo.loginFailedMessage ? 1 : 0);
}
function errorMessagesAccordion(s) {
  const eo = s.errorOpts;
  const set = (patch) => { setState({ errorOpts: { ...getState().errorOpts, ...patch } }); applyConfig(); render(); renderInspector(); };
  const body = el('div', 'sec-body');
  body.appendChild(infoHint(
    'Control the error pop-ups and messages ThoughtSpot shows inside the embed.',
    'Suppress error alerts and Login-failed message are init() options: they apply to every embed on the page. Show alerts is per embed. To catch errors yourself, listen for EmbedEvent.Error — the SDK Code tab includes a handler that shows a banner in your app.'));
  body.appendChild(toggleField('Suppress error alerts', eo.suppressErrorAlerts, on => set({ suppressErrorAlerts: on }),
    'init({ suppressErrorAlerts: true }) — stops the SDK\'s browser alert() pop-ups (e.g. duplicate token, blocked cookies).'));
  body.appendChild(toggleField('Show alerts', eo.showAlerts, on => set({ showAlerts: on }),
    'Per-embed showAlerts. Off sends showAlerts: false so ThoughtSpot hides its in-embed alert banners.'));
  body.appendChild(textField('Login-failed message', eo.loginFailedMessage, v => set({ loginFailedMessage: v }), 'Not logged in'));
  body.appendChild(el('div', 'fld-hint',
    'Shown in place of the embed when sign-in fails, including when the token endpoint is rate limited. Plain text, up to 200 characters.'));
  body.appendChild(el('div', 'fld-hint',
    'To replace a specific ThoughtSpot message, add a swap under Text overrides above.'));
  body.appendChild(el('div', 'fld-hint',
    'Seeing "too many requests" when switching tabs? Call init() once, not per tab. Keep tab embeds alive, or debounce tab switches.'));
  return accordion('Error messages', errorOptsCount(s), body);
}

// Ranked selector candidates extracted from pasted DevTools HTML (root + all descendants).
// Lives outside the state → survives re-renders via the module-level styCandidates.
const CAND_TIER_LABEL = { best: 'Most stable', good: 'Stable', ok: 'Fair', weak: 'Risky' };
// Select-then-act picker: the candidates are alternative ways to hit the SAME element, so you
// choose ONE (radio), then pick the action once in the footer bar — no per-row dropdown clutter.
function candidatePicker() {
  const panel = el('div', 'cand-panel');

  // Header — what the list is and how to use it.
  const head = el('div', 'cand-head');
  const heading = el('div', 'cand-heading');
  const n = styCandidates.length;
  const title = el('div', 'cand-title'); title.textContent = `${n} way${n === 1 ? '' : 's'} to target that element`;
  const sub = el('div', 'cand-sub'); sub.textContent = 'These all point at the same element. Pick the most stable one, choose what to do, then Add.';
  heading.append(title, sub);
  const close = el('button', 'frow-x', '✕'); close.type = 'button'; close.title = 'Dismiss';
  close.addEventListener('click', () => { styCandidates = null; candSelected = null; renderInspector(); });
  head.append(heading, close);
  panel.appendChild(head);

  // Default selection: keep the prior pick if it's still un-added, else the top un-added row.
  if (!candSelected || !styCandidates.some(c => c.selector === candSelected && !c.added)) {
    const open = styCandidates.find(c => !c.added);
    candSelected = open ? open.selector : (styCandidates[0] ? styCandidates[0].selector : null);
  }

  const list = el('div', 'cand-list');
  const rowEls = [];
  styCandidates.forEach(cand => {
    const tier = cand.tier || 'weak';
    const row = el('div', `cand-row tier-${tier}` + (cand.added ? ' is-added' : '') + (cand.selector === candSelected ? ' is-sel' : ''));
    if (!cand.added) { row.setAttribute('role', 'button'); row.tabIndex = 0; }

    const radio = el('span', 'cand-radio');
    const body = el('div', 'cand-body');

    // Stability badge + which element this matches (+ an "Added" flag once used).
    const top = el('div', 'cand-top');
    const badge = el('span', `cand-badge badge-${tier}`); badge.textContent = CAND_TIER_LABEL[tier];
    const ctx = el('span', 'cand-ctx'); ctx.textContent = `<${cand.tag}>` + (cand.isRoot ? ' · the element you pasted' : '');
    top.append(badge, ctx);
    if (cand.added) top.append(el('span', 'cand-done', '✓ Added'));

    // Full selector (wraps, never truncated) + plain-language stability reason.
    const selEl = el('code', 'cand-sel'); selEl.textContent = cand.selector;
    const why = el('div', 'cand-why'); why.textContent = cand.why;
    body.append(top, selEl, why);
    row.append(radio, body);

    if (!cand.added) {
      const pick = () => { candSelected = cand.selector; rowEls.forEach(r => r.classList.toggle('is-sel', r === row)); };
      row.addEventListener('click', pick);
      row.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
    }
    rowEls.push(row);
    list.appendChild(row);
  });
  panel.appendChild(list);

  // Footer action bar — choose the action once, apply to the selected target.
  const bar = el('div', 'cand-bar');
  const barLbl = el('div', 'cand-bar-lbl'); barLbl.textContent = 'Do this to the selected target:';
  const barRow = el('div', 'cand-bar-row');
  const act = el('select', 'inp inp-sm cand-act');
  act.innerHTML = '<option value="hide">Hide the element</option><option value="show">Force it to show</option><option value="custom">Add a blank rule to edit</option>';
  const add = el('button', 'sec-apply cand-add', '+ Add rule');
  add.addEventListener('click', () => {
    const cand = styCandidates.find(c => c.selector === candSelected && !c.added);
    if (!cand) { toast('Pick a target above first.'); return; }
    const decls = act.value === 'hide' ? { display: 'none !important' }
      : act.value === 'show' ? { display: 'block !important', opacity: '1 !important', visibility: 'visible !important' }
      : {};
    const st = { ...getState().styles };
    st.rules = { ...st.rules, [cand.selector]: { ...(st.rules[cand.selector] || {}), ...decls } };
    cand.added = true; candSelected = null; // re-derive next open row on rebuild
    setState({ styles: st }); renderInspector();
    toast(`Added: ${cand.selector}`, 'success');
  });
  barRow.append(act, add);
  bar.append(barLbl, barRow);
  panel.appendChild(bar);

  return panel;
}
function kvRow(key, val, bucket) {
  const wrap = el('div', 'sty-row');
  const r = el('div', 'frow');
  const k = el('input', 'inp inp-sm'); k.placeholder = '--ts-var-root-background'; k.value = key;
  k.setAttribute('list', 'ts-var-list'); // autocomplete over the documented --ts-var catalog
  const v = el('input', 'inp inp-sm'); v.placeholder = '#0F1623'; v.value = val;
  const sw = el('input', 'sty-swatch'); sw.type = 'color'; sw.title = 'Pick a color';
  const x = el('button', 'frow-x', '✕');
  const lint = el('div', 'lint-row'); lint.hidden = true;
  const commit = () => {
    const st = { ...getState().styles }; const b = { ...st[bucket] }; delete b[key];
    if (k.value.trim()) b[k.value.trim()] = v.value.trim();
    st[bucket] = b; setState({ styles: st });
    key = k.value.trim(); // keep the closure key current so the next edit replaces, not duplicates
  };
  // The swatch appears whenever the value parses as a CSS color (hex, rgb(), named…).
  const syncSwatch = () => {
    const t = v.value.trim();
    const isColor = t !== '' && CSS.supports('color', t);
    sw.hidden = !isColor;
    if (isColor && /^#[0-9a-f]{6}$/i.test(t)) sw.value = t;
  };
  const refreshLint = () => {
    lint.innerHTML = '';
    const problems = lintVarName(k.value.trim());
    lint.hidden = !problems.length;
    problems.forEach(p => {
      const m = el('span', 'lint-msg'); m.textContent = p.msg; lint.appendChild(m);
      if (p.fix) {
        const f = el('button', 'lint-fix'); f.type = 'button'; f.textContent = p.fix.label;
        f.addEventListener('click', () => { k.value = p.fix.value; commit(); refreshLint(); });
        lint.appendChild(f);
      }
    });
  };
  sw.addEventListener('input', () => { v.value = sw.value; });
  sw.addEventListener('change', () => { commit(); syncSwatch(); });
  k.addEventListener('change', () => { commit(); refreshLint(); });
  v.addEventListener('change', () => { commit(); syncSwatch(); });
  x.addEventListener('click', () => { const st = { ...getState().styles }; const b = { ...st[bucket] }; delete b[key]; st[bucket] = b; setState({ styles: st }); renderInspector(); });
  r.append(k, v, sw, x);
  wrap.append(r, lint);
  syncSwatch(); refreshLint();
  return wrap;
}
// Text-override row (customizations.content.strings / stringIDs) — plain key→value; no swatch/lint.
// Turn ThoughtSpot exposed-translation labels into { id, text } pairs. With exposeTranslationIDs on,
// each label renders as <visibleText[stringID]> (some builds wrap the markers as "|| text [stringID] ||").
// We only need the token inside [ ]; the preceding visible text is captured so the replacement can be
// seeded with the original wording. Deduped, order-preserving. IDs are dotted/kebab identifiers.
function parseExposedLabels(raw) {
  const out = [], seen = new Set();
  if (typeof raw !== 'string') return out;
  const re = /([^\[\]<>|]*?)\s*\[([A-Za-z0-9_][\w.\-]*)\]/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const id = m[2].trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, text: m[1].replace(/[<>|]/g, '').trim() });
  }
  return out;
}
// If a whole exposed label is pasted into a string-ID field, keep just the [stringID] token.
function extractStringId(raw) {
  const pairs = parseExposedLabels(raw);
  return pairs.length ? pairs[0].id : String(raw ?? '').trim();
}
function strRow(key, val, bucket, kPlaceholder, vPlaceholder) {
  const wrap = el('div', 'sty-row');
  const r = el('div', 'frow');
  const k = el('input', 'inp inp-sm'); k.placeholder = kPlaceholder; k.value = key;
  const v = el('input', 'inp inp-sm'); v.placeholder = vPlaceholder; v.value = val;
  const x = el('button', 'frow-x', '✕');
  const commit = () => {
    const st = { ...getState().styles }; const b = { ...st[bucket] }; delete b[key];
    // stringIDs: paste a full "…[stringID]…" label and we keep just the ID (strings stays literal).
    const newKey = bucket === 'stringIDs' ? extractStringId(k.value) : k.value.trim();
    if (newKey !== k.value) k.value = newKey; // reflect the cleaned ID back into the field
    if (newKey) b[newKey] = v.value.trim();
    st[bucket] = b; setState({ styles: st });
    key = newKey; // keep the closure key current so the next edit replaces, not duplicates
  };
  k.addEventListener('change', commit);
  v.addEventListener('change', commit);
  x.addEventListener('click', () => { const st = { ...getState().styles }; const b = { ...st[bucket] }; delete b[key]; st[bucket] = b; setState({ styles: st }); renderInspector(); });
  r.append(k, v, x);
  wrap.append(r);
  return wrap;
}
function ruleRow(sel, decls) {
  const wrap = el('div', 'sty-row');
  const r = el('div', 'frow');
  const s = el('input', 'inp inp-sm'); s.placeholder = '[data-testid="share-button"]'; s.value = sel;
  const d = el('input', 'inp inp-sm'); d.placeholder = 'display: none !important'; d.value = declsToText(decls);
  const x = el('button', 'frow-x', '✕');
  const lint = el('div', 'lint-row'); lint.hidden = true;
  const commit = () => {
    const st = { ...getState().styles }; const rules = { ...st.rules }; delete rules[sel];
    // declsFromText splits on top-level ';'/':' only — url(data:image/png;base64,…) and
    // content: ";" survive intact (the old naive split corrupted them).
    if (s.value.trim()) rules[s.value.trim()] = declsFromText(d.value);
    st.rules = rules; setState({ styles: st });
    sel = s.value.trim(); // keep the closure key current so the next edit replaces, not duplicates
    refreshLint();
  };
  const refreshLint = () => {
    lint.innerHTML = '';
    const problems = [];
    const selVal = s.value.trim();
    const selOk = !selVal || validSelector(selVal);
    s.classList.toggle('inp--invalid', !selOk);
    if (!selOk) problems.push({ msg: 'Selector does not parse — check the syntax.' });
    else problems.push(...lintSelector(selVal));
    const parsed = declsFromText(d.value);
    const bad = Object.entries(parsed).filter(([p, v]) => !validDeclValue(p, v)).map(([p]) => p);
    d.classList.toggle('inp--invalid', bad.length > 0);
    if (bad.length) problems.push({ msg: `Not valid CSS (property or value): ${bad.join(', ')}` });
    problems.push(...lintDecls(parsed));
    lint.hidden = !problems.length;
    problems.forEach(p => {
      const m = el('span', 'lint-msg'); m.textContent = p.msg; lint.appendChild(m);
      if (p.fix) {
        const f = el('button', 'lint-fix'); f.type = 'button'; f.textContent = p.fix.label;
        f.addEventListener('click', () => { p.fix.apply({ s, d }); commit(); });
        lint.appendChild(f);
      }
    });
  };
  s.addEventListener('change', commit); d.addEventListener('change', commit);
  x.addEventListener('click', () => { const st = { ...getState().styles }; const rules = { ...st.rules }; delete rules[sel]; st.rules = rules; setState({ styles: st }); renderInspector(); });
  r.append(s, d, x);
  wrap.append(r, lint);
  refreshLint();
  return wrap;
}
// Pull style rules out of a parsed CSSRuleList into the { selector: { prop: 'value [!important]' } }
// shape that rules_UNSTABLE expects. Only CSSStyleRule entries are kept (skips @media/@font-face/etc.).
function extractCssRules(cssRules) {
  const rules = {};
  for (const rule of cssRules) {
    if (!(rule instanceof CSSStyleRule)) continue;
    // Parse style.cssText (not the indexed longhands): it keeps shorthands as authored —
    // `background: url(…) no-repeat` stays ONE declaration instead of exploding into nine
    // longhands — and serializes !important inline where declsFromText preserves it.
    const decls = declsFromText(rule.style.cssText);
    if (Object.keys(decls).length) rules[rule.selectorText] = { ...(rules[rule.selectorText] || {}), ...decls };
  }
  return rules;
}
// Parse a raw CSS string using the browser's own CSS engine, so selectors/declarations are
// validated exactly as ThoughtSpot will see them. Prefers a constructable stylesheet (no DOM
// side effects); falls back to a detached <style> for older engines. Returns { rules, error? }.
function parseCssText(cssText) {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(cssText);
    return { rules: extractCssRules(sheet.cssRules) };
  } catch (_) {
    try {
      const styleEl = el('style');
      styleEl.textContent = cssText;
      document.head.appendChild(styleEl);
      const rules = styleEl.sheet ? extractCssRules(styleEl.sheet.cssRules) : {};
      styleEl.remove();
      return { rules };
    } catch (e) {
      return { rules: {}, error: e.message };
    }
  }
}
// Detect the SDK's own config shape (a `rules_UNSTABLE: { … }` object literal, or a bare
// { selector: { prop: value } } map) so we route it to the JS parser instead of the CSS engine.
// Signal: the rules_UNSTABLE key, or a nested object literal — a `{` that opens before the first
// `}` — which a real CSS declaration block never contains (its next brace is always the close).
function looksLikeRulesObject(raw) {
  const t = raw.trim();
  if (/\brules_UNSTABLE\b/.test(t)) return true;
  const s = t.replace(/'[^']*'|"[^"]*"/g, ''); // ignore braces inside quoted selectors/values
  const open = s.indexOf('{');
  if (open === -1) return false;
  const rest = s.slice(open + 1);
  const nextOpen = rest.indexOf('{');
  const nextClose = rest.indexOf('}');
  return nextOpen !== -1 && (nextClose === -1 || nextOpen < nextClose);
}
// camelCase → kebab-case so pasted JS-style props (backgroundColor) match what the CSS path emits.
// Custom properties (--ts-var-*) are left untouched.
function cssProp(p) {
  return p.startsWith('--') ? p : p.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
}
// Recursively locate the rules_UNSTABLE map, so the full customizations wrapper works too.
function findRulesUnstable(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.rules_UNSTABLE && typeof obj.rules_UNSTABLE === 'object') return obj.rules_UNSTABLE;
  for (const v of Object.values(obj)) { const f = findRulesUnstable(v); if (f) return f; }
  return null;
}
// Parse a pasted object literal into the same { selector: { prop: 'value' } } shape parseCssText
// returns. When there's no rules_UNSTABLE key, the object IS the rules map.
//
// This is a NON-EXECUTING parser. It used to be `new Function('return (' + raw + ')')()`, i.e. the
// paste box ran arbitrary pasted JavaScript in the page's origin — with no CSP to fall back on, a
// "copy this snippet from a colleague" flow was remote code execution. The tolerant JS-literal
// grammar (single quotes, unquoted keys, trailing commas, comments) is reproduced by hand below and
// converted to strict JSON, so nothing is ever evaluated.
//
// Grammar accepted: { key: value, … } where a key is a quoted string or a bare JS identifier, and a
// value is a nested object, an ARRAY, a quoted string, a number, or true/false/null. Anything else
// — a call, a template literal, any other expression — is a parse error and takes the existing
// error path. Arrays are load-bearing, not a convenience: `findRulesUnstable` exists so a user can
// paste a whole customizations/ViewConfig wrapper and have the rules dug out of it, and such a
// wrapper routinely carries `visibleActions: ['save','edit']` / `hiddenActions` / `runtimeFilters`.
// Rejecting them broke a paste that `new Function` used to accept. They stay non-executing because
// they go out through the same JSON.stringify → JSON.parse path as every other value.
// Advance past whitespace and // or /* */ comments — all three are legal in the shape people paste.
// Standalone so the wrapping decision below can look past a leading comment too.
function skipTrivia(s, i) {
  for (;;) {
    const c = s[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
    if (c === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (c === '/' && s[i + 1] === '*') {
      const e = s.indexOf('*/', i + 2);
      if (e === -1) return s.length; // unterminated — the caller's parse fails on the missing '{'
      i = e + 2;
      continue;
    }
    return i;
  }
}
function jsObjectLiteralToJson(text) {
  // A bare `rules_UNSTABLE: { … }` fragment gets braces; a full `{ … }` literal does not. The
  // decision looks PAST leading trivia, or a paste that opens with a comment gets wrapped twice.
  const s = text[skipTrivia(text, 0)] === '{' ? text : `{${text}}`;
  let i = 0;
  const fail = (m) => { throw new Error(`${m} at character ${i + 1}`); };
  const ws = () => { i = skipTrivia(s, i); };

  // Read a quoted string into its VALUE; the caller re-emits it with JSON.stringify, which is what
  // normalises single quotes and any escape JSON would otherwise reject.
  const readString = () => {
    const quote = s[i++];
    let out = '';
    for (;;) {
      const c = s[i];
      if (c === undefined) fail('unterminated string');
      if (c === '\\') {
        const n = s[i + 1];
        if (n === undefined) fail('unterminated escape');
        if (n === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
          out += String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16));
          i += 6;
          continue;
        }
        out += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' })[n] ?? n;
        i += 2;
        continue;
      }
      if (c === quote) { i++; return out; }
      out += c;
      i++;
    }
  };

  const IDENT = /[A-Za-z_$][A-Za-z0-9_$-]*/y; // bare keys: rules_UNSTABLE, display, backgroundColor
  const readKey = () => {
    ws();
    const c = s[i];
    if (c === '"' || c === "'") return readString();
    IDENT.lastIndex = i;
    const m = IDENT.exec(s);
    if (!m) fail('expected a property name (quote a selector that is not a plain identifier)');
    i = IDENT.lastIndex;
    return m[0];
  };

  const LITERAL = /-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|true|false|null/y;
  const readValue = () => {
    ws();
    const c = s[i];
    if (c === '{') return readObject();
    if (c === '[') return readArray();
    if (c === '"' || c === "'") return JSON.stringify(readString());
    LITERAL.lastIndex = i;
    const m = LITERAL.exec(s);
    if (!m) fail('unsupported value — only strings, numbers, true/false/null, arrays and nested objects are allowed');
    i = LITERAL.lastIndex;
    return m[0];
  };

  const readObject = () => {
    if (s[i] !== '{') fail("expected '{'");
    i++;
    const parts = [];
    for (;;) {
      ws();
      if (s[i] === '}') { i++; break; } // also how a trailing comma lands here
      if (s[i] === undefined) fail("unterminated object — missing '}'");
      const key = readKey();
      ws();
      if (s[i] !== ':') fail("expected ':' after the property name");
      i++;
      const val = readValue();
      parts.push(JSON.stringify(key) + ':' + val);
      ws();
      if (s[i] === ',') { i++; continue; }
      if (s[i] === '}') { i++; break; }
      fail("expected ',' or '}'");
    }
    return '{' + parts.join(',') + '}';
  };

  const readArray = () => {
    if (s[i] !== '[') fail("expected '['");
    i++;
    const items = [];
    for (;;) {
      ws();
      if (s[i] === ']') { i++; break; } // also how a trailing comma lands here
      if (s[i] === undefined) fail("unterminated array — missing ']'");
      items.push(readValue());
      ws();
      if (s[i] === ',') { i++; continue; }
      if (s[i] === ']') { i++; break; }
      fail("expected ',' or ']'");
    }
    return '[' + items.join(',') + ']';
  };

  ws();
  const json = readObject();
  ws();
  if (i < s.length) fail('unexpected trailing input');
  return json;
}
function parseRulesObject(raw) {
  let obj;
  try { obj = JSON.parse(jsObjectLiteralToJson(raw.trim())); }
  catch (e) { return { rules: {}, error: e.message }; }
  if (!obj || typeof obj !== 'object') return { rules: {}, error: 'Not an object literal.' };
  return { rules: normalizeRulesMap(findRulesUnstable(obj) || obj) };
}
// { selector: { prop: value } } map (from JSON or an eval'd literal) → the clean string-valued
// shape rules_UNSTABLE expects. Skips non-object entries; camelCase props become kebab-case.
function normalizeRulesMap(map) {
  const rules = {};
  if (!map || typeof map !== 'object' || Array.isArray(map)) return rules;
  for (const [sel, decls] of Object.entries(map)) {
    if (!decls || typeof decls !== 'object' || Array.isArray(decls)) continue;
    const clean = {};
    for (const [p, v] of Object.entries(decls)) if (v != null && typeof v !== 'object') clean[cssProp(p)] = String(v);
    if (Object.keys(clean).length) rules[sel] = clean;
  }
  return rules;
}
function normalizeVarsMap(vars) {
  const out = {};
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) return out;
  Object.entries(vars).forEach(([k, v]) => { if (v != null && typeof v !== 'object') out[k] = String(v); });
  return out;
}

// ── Custom-styles intelligence: catalog, presets, parsing, linting ────────────

// The documented --ts-var catalog (developers.thoughtspot.com → "CSS variables reference",
// sample variables file). Powers autocomplete + typo suggestions. Note: the docs say this
// covers the COMMON set for a release — an unlisted variable may still be valid.
const TS_VAR_CATALOG = {
  'Root & app': ['--ts-var-root-color', '--ts-var-root-background', '--ts-var-root-font-family', '--ts-var-root-text-transform', '--ts-var-root-secondary-color', '--ts-var-application-color'],
  'Navigation': ['--ts-var-nav-color', '--ts-var-nav-background'],
  'Buttons': ['--ts-var-button-border-radius', '--ts-var-button--icon-border-radius',
    '--ts-var-button--primary-color', '--ts-var-button--primary-background', '--ts-var-button--primary--hover-background', '--ts-var-button--primary--font-family', '--ts-var-button--primary--active-background',
    '--ts-var-button--secondary-color', '--ts-var-button--secondary-background', '--ts-var-button--secondary--hover-background', '--ts-var-button--secondary--font-family', '--ts-var-button--secondary--active-background',
    '--ts-var-button--tertiary-color', '--ts-var-button--tertiary-background', '--ts-var-button--tertiary--hover-background', '--ts-var-button--tertiary--active-background'],
  'Checkboxes': ['--ts-var-checkbox-error-border', '--ts-var-checkbox-border-color', '--ts-var-checkbox-hover-border', '--ts-var-checkbox-active-color', '--ts-var-checkbox-checked-color', '--ts-var-checkbox-checked-disabled', '--ts-var-checkbox-highlighted-hover-color', '--ts-var-checkbox-background-color'],
  // "seperator" is the documented spelling — do not "fix" it.
  'Menus': ['--ts-var-menu-color', '--ts-var-menu-background', '--ts-var-menu-font-family', '--ts-var-menu-text-transform', '--ts-var-menu--hover-background', '--ts-var-menu-seperator-background', '--ts-var-menu-selected-text-color'],
  'Dialogs': ['--ts-var-dialog-body-background', '--ts-var-dialog-body-color', '--ts-var-dialog-header-background', '--ts-var-dialog-header-color', '--ts-var-dialog-footer-background'],
  'Lists & controls': ['--ts-var-segment-control-hover-background', '--ts-var-list-selected-background', '--ts-var-list-hover-background'],
  'Liveboard': ['--ts-var-liveboard-edit-bar-background', '--ts-var-liveboard-cross-filter-layout-background'],
  'Visualizations': ['--ts-var-viz-title-color', '--ts-var-viz-title-font-family', '--ts-var-viz-title-text-transform', '--ts-var-viz-description-color', '--ts-var-viz-description-font-family', '--ts-var-viz-description-text-transform', '--ts-var-viz-border-radius', '--ts-var-viz-box-shadow', '--ts-var-viz-background', '--ts-var-viz-legend-hover-background'],
  'Filter chips': ['--ts-var-chip-border-radius', '--ts-var-chip-title-font-family', '--ts-var-chip-box-shadow', '--ts-var-chip-background', '--ts-var-chip-color', '--ts-var-chip--hover-background', '--ts-var-chip--hover-color', '--ts-var-chip--active-background', '--ts-var-chip--active-color'],
  'Axis': ['--ts-var-axis-title-color', '--ts-var-axis-title-font-family', '--ts-var-axis-data-label-color', '--ts-var-axis-data-label-font-family'],
  'Answers': ['--ts-var-answer-chart-select-background', '--ts-var-answer-chart-hover-background', '--ts-var-answer-view-table-chart-switcher-active-background', '--ts-var-answer-view-table-chart-switcher-background', '--ts-var-answer-edit-panel-background-color', '--ts-var-answer-data-panel-background-color'],
  'Spotter': ['--ts-var-spotter-input-background', '--ts-var-spotter-prompt-background'],
  'Search': ['--ts-var-search-data-button-font-color', '--ts-var-search-data-button-background', '--ts-var-search-data-button-font-family', '--ts-var-search-bar-text-font-color', '--ts-var-search-bar-text-font-family', '--ts-var-search-bar-text-font-style', '--ts-var-search-bar-background', '--ts-var-search-auto-complete-background', '--ts-var-search-auto-complete-font-color', '--ts-var-search-auto-complete-subtext-font-color', '--ts-var-search-navigation-button-background', '--ts-var-search-bar-navigation-help-text-background', '--ts-var-search-bar-auto-complete-hover-background'],
  'Homepage': ['--ts-var-home-watchlist-selected-text-color', '--ts-var-home-card-color', '--ts-var-home-favorite-suggestion-card-text-color', '--ts-var-home-favorite-suggestion-card-text-font-color', '--ts-var-home-favorite-suggestion-card-background', '--ts-var-home-favorite-suggestion-card-icon-color'],
  'Sage / NL search': ['--ts-var-sage-bar-header-background-color', '--ts-var-source-selector-background-color', '--ts-var-sage-search-box-font-color', '--ts-var-sage-search-box-background-color', '--ts-var-sage-embed-background-color', '--ts-var-sage-seed-questions-background', '--ts-var-sage-seed-questions-font-color', '--ts-var-sage-seed-questions-hover-background', '--ts-var-source-selector-hover-color'],
};
const TS_VAR_ALL = Object.values(TS_VAR_CATALOG).flat();

function attrSel(attr, val) { return `[${attr}="${String(val).replace(/"/g, '\\"')}"]`; }

// A class ending in a hash-ish suffix (letters+digits, ≥4 chars, contains a digit) after a
// separator — e.g. answerActionsCompact-x7f3z — is minifier output; only the stem survives
// releases. css-modules names (divider-module__includeSectionBorder) have no digit → kept as-is.
function hashedClassInfo(cls) {
  if (/^css-[a-z0-9]+$/i.test(cls)) return null; // emotion/styled-components — no stable stem at all
  const m = cls.match(/^([A-Za-z][A-Za-z-]{3,}?)[-_]{1,2}((?=[A-Za-z\d]*\d)[A-Za-z\d]{4,})$/);
  return m ? { stem: m[1] } : null;
}

// Walk the pasted element AND its descendants, harvesting every plausible hook, ranked by
// stability: data-testid > aria-label > id > class. Hash-suffixed classes become
// [class*="stem"] substring matches so they survive TS release re-hashing.
function collectSelectorCandidates(root) {
  const cands = []; const seen = new Set();
  const nodes = [root, ...root.querySelectorAll('*')].slice(0, 300);
  nodes.forEach(node => {
    const isRoot = node === root;
    const add = (selector, score, why, tier) => {
      if (!selector || seen.has(selector)) return;
      seen.add(selector);
      cands.push({ selector, score: score + (isRoot ? 15 : 0), tag: node.tagName.toLowerCase(), why, tier, isRoot });
    };
    if (node.dataset?.testid) add(attrSel('data-testid', node.dataset.testid), 100, 'A test id — the most reliable hook. Survives ThoughtSpot updates.', 'best');
    const aria = node.getAttribute('aria-label');
    if (aria) add(attrSel('aria-label', aria), 85, 'An accessibility label — stable, but changes if the UI language changes.', 'good');
    if (node.id && !/^\d|\d{3,}/.test(node.id)) add(`#${node.id}`, 80, 'The element id — usually stable across updates.', 'good');
    [...(node.classList || [])].forEach(cls => {
      const h = hashedClassInfo(cls);
      if (h) add(`[class*="${h.stem}"]`, 70, `Matches the stable part of “${cls}” — survives ThoughtSpot renaming that class.`, 'ok');
      else if (!/^css-/.test(cls)) add(`.${cls}`, 55, 'A plain CSS class — may break when ThoughtSpot updates.', 'weak');
    });
  });
  return cands.sort((a, b) => b.score - a.score).slice(0, 8);
}

// Split "a: b; c: url(data:image/png;base64,x)" on TOP-LEVEL semicolons only (quotes and
// parens protect their contents), then each part on its first top-level colon.
function splitDecls(text) {
  const parts = []; let cur = '', depth = 0, quote = null;
  for (const ch of String(text)) {
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ';' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts.map(p => {
    let i = -1, d2 = 0, q2 = null;
    for (let j = 0; j < p.length; j++) {
      const ch = p[j];
      if (q2) { if (ch === q2) q2 = null; continue; }
      if (ch === '"' || ch === "'") { q2 = ch; continue; }
      if (ch === '(') d2++;
      else if (ch === ')') d2 = Math.max(0, d2 - 1);
      else if (ch === ':' && d2 === 0) { i = j; break; }
    }
    if (i <= 0) return null;
    const prop = p.slice(0, i).trim(), val = p.slice(i + 1).trim();
    return prop && val ? [prop, val] : null;
  }).filter(Boolean);
}
function declsFromText(text) { const o = {}; splitDecls(text).forEach(([p, v]) => { o[p] = v; }); return o; }
function declsToText(decls) { return Object.entries(decls || {}).map(([p, v]) => `${p}: ${v}`).join('; '); }

function validSelector(sel) {
  if (!sel) return false;
  try { document.querySelector(sel); return true; } catch { return false; }
}
// CSS.supports validates prop+value exactly as this browser's engine will (the iframe runs the
// same engine). Custom properties are always valid; '!important' must be stripped first.
function validDeclValue(prop, val) {
  if (prop.startsWith('--')) return true;
  try { return CSS.supports(prop, String(val).replace(/\s*!important\s*$/i, '')); } catch { return false; }
}

function lintSelector(sel) {
  if (!sel) return [];
  const out = [];
  if (/\.css-[a-z0-9]+/i.test(sel)) out.push({ msg: '.css-* classes are build-generated — they change on every TS release. Prefer [data-testid], [aria-label], or a [class*="stem"] match.' });
  (sel.match(/\.([A-Za-z][\w-]{3,})/g) || []).forEach(tok => {
    const cls = tok.slice(1);
    const h = hashedClassInfo(cls);
    if (h) out.push({
      msg: `.${cls} looks hash-suffixed — fragile across releases.`,
      fix: { label: `Use [class*="${h.stem}"]`, apply: ({ s }) => { s.value = s.value.replace(tok, `[class*="${h.stem}"]`); } },
    });
  });
  if (/:nth-(child|of-type)/.test(sel)) out.push({ msg: ':nth-* is order-dependent — breaks if ThoughtSpot reorders elements.' });
  return out;
}

// TS's own styles usually win inside the iframe; the official rules_UNSTABLE docs put
// !important on every value. Advise (with a one-click fix) when any declaration lacks it.
function lintDecls(decls) {
  const missing = Object.entries(decls).filter(([, v]) => v && !/!important\s*$/i.test(v)).map(([p]) => p);
  if (!missing.length) return [];
  const fixed = {};
  Object.entries(decls).forEach(([p, v]) => { fixed[p] = /!important\s*$/i.test(v) ? v : `${v} !important`; });
  return [{
    msg: `Missing !important (TS's own styles usually win without it): ${missing.join(', ')}.`,
    fix: { label: '+ !important on all', apply: ({ d }) => { d.value = declsToText(fixed); } },
  }];
}

function lintVarName(name) {
  if (!name) return [];
  if (!name.startsWith('--')) {
    return [{ msg: 'Custom properties must start with "--".', ...(name.startsWith('ts-var') && { fix: { label: `Use --${name}`, value: `--${name}` } }) }];
  }
  if (name.startsWith('--ts-var') && !TS_VAR_ALL.includes(name)) {
    const near = suggestVar(name);
    return [{
      msg: 'Not in the documented --ts-var catalog (may still work — the list covers the common set).',
      ...(near && near !== name && { fix: { label: `Did you mean ${near}?`, value: near } }),
    }];
  }
  return [];
}

function levDist(a, b) { // O(len²) is fine — the catalog is ~100 short names
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}
function suggestVar(name) {
  let best = null, bestD = Infinity;
  TS_VAR_ALL.forEach(v => { const dist = levDist(name, v); if (dist < bestD) { bestD = dist; best = v; } });
  return bestD <= 6 ? best : null;
}

// Pasting a full theme stylesheet (like TS's sample css-variables.css) should land the
// `:root { --ts-var-…: … }` custom properties in the VARIABLES bucket, not as a rule.
function splitRootVariables(rules) {
  const vars = {}, rest = {};
  Object.entries(rules).forEach(([sel, decls]) => {
    if (/^(:root|html|body)$/i.test(sel.trim())) {
      const keep = {};
      Object.entries(decls).forEach(([p, v]) => { if (p.startsWith('--')) vars[p] = v; else keep[p] = v; });
      if (Object.keys(keep).length) rest[sel] = keep;
    } else rest[sel] = decls;
  });
  return { vars, rest };
}

// Auto-detect what got pasted into the smart box:
//   leading '<'                      → element HTML   → ranked selector candidates
//   JSON with variables/rules/cssUrl → styles-JSON import (the ⧉ Copy styles JSON shape)
//   JSON / JS object literal         → rules_UNSTABLE object
//   anything else                    → CSS text (via the browser's own CSS engine)
function detectPaste(raw) {
  const t = raw.trim();
  if (t.startsWith('<')) {
    const doc = new DOMParser().parseFromString(t, 'text/html');
    const root = doc.body.firstElementChild;
    if (!root) return { kind: 'html', error: 'could not parse — paste the full element from DevTools' };
    return { kind: 'html', candidates: collectSelectorCandidates(root) };
  }
  try {
    const j = JSON.parse(t);
    if (j && typeof j === 'object' && !Array.isArray(j)) {
      if (j.variables || j.rules || j.cssUrl) {
        return {
          kind: 'import',
          vars: normalizeVarsMap(j.variables),
          rules: normalizeRulesMap(j.rules || {}),
          cssUrl: typeof j.cssUrl === 'string' && /^https?:\/\//.test(j.cssUrl) ? j.cssUrl : '',
        };
      }
      return { kind: 'rules', rules: normalizeRulesMap(findRulesUnstable(j) || j) };
    }
  } catch (_) { /* not JSON — fall through */ }
  if (looksLikeRulesObject(t)) {
    const r = parseRulesObject(t);
    return { kind: 'rules', rules: r.rules, error: r.error };
  }
  const { rules, error } = parseCssText(t);
  if (error) return { kind: 'css', error };
  const { vars, rest } = splitRootVariables(rules);
  return { kind: 'css', rules: rest, vars };
}

// ═══ CUSTOM LIVEBOARD — website-native filter bar ════════════════════════════

/** Discover all columns from the liveboard, then rebuild the active filter dropdowns. */
async function cfbBuild() {
  if (_cfbBuilding) return;
  _cfbBuilding = true;
  const container = $('#cfb-dropdowns');
  try {
    // Restore persisted setup (shared link / reload) instead of wiping it.
    const saved = getState();
    if (!cfbCols.length && saved.cfbCols?.length) cfbCols = [...saved.cfbCols];
    cfbSelected = { ...(saved.cfbSelected || {}) };
    cfbSort = { ...(saved.cfbSort || {}) };
    cfbOrder = { ...(saved.cfbOrder || {}) };
    cfbMetric = { ...(saved.cfbMetric || {}) };
    // Show a placeholder while the single liveboard/data fetch resolves.
    if (container && cfbCols.length) container.innerHTML = '<span class="cfb-loading">Loading filters…</span>';
    await cfbLoadData();                 // ONE fetch → columns + every column's values
    if (!container) return;
    container.innerHTML = '';
    // Values are now cache-resident, so this loop is synchronous-fast (no per-column network).
    for (const col of cfbCols) {
      container.appendChild(cfbBuildDropdown(col, cfbValueCache[col] || []));
    }
    container.appendChild(cfbAddBtn(container));
    cfbApply(); // re-apply restored selections to the live embed
  } finally {
    _cfbBuilding = false;
  }
}

/**
 * Fetch the liveboard's data EXACTLY ONCE and derive both the full column list and every
 * column's distinct values from that single payload. Cached per-liveboard, so adding filter
 * columns, re-renders, and the value lookups below never trigger another network round-trip.
 * (Previously each column re-fetched the entire 10k-row dataset — the cause of slow loads.)
 */
async function cfbLoadData() {
  const s = getState();
  if (!s.liveboardId) return;
  if (cfbLoadedFor === s.liveboardId && cfbAllColumns.length) return;   // already loaded
  if (_cfbLoadPromise) return _cfbLoadPromise;                          // dedupe concurrent callers
  _cfbLoadPromise = (async () => {
    let contents = [];
    try {
      if (s.authType && s.authType !== 'None') {
        // The proxy forwards the CALLER'S token (it never mints an admin one), so send ours.
        const token = Discovery.getBearerToken();
        const res = await fetch(`${API_BASE}/api/filter-values`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ liveboardId: s.liveboardId }),   // no column → raw contents
        });
        recordApi({ scope: 'playground', method: 'POST', path: '/api/filter-values', status: res.status });
        if (res.ok) contents = (await res.json()).contents || [];
        else if (res.status === 401) logEvent('CustomFilter', '✗ filter values need a minted token — open Token claims… and Mint & apply first.');
      } else {
        const host = s.host.replace(/\/+$/, '');
        const res = await fetch(`${host}/api/rest/2.0/metadata/liveboard/data`, {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ metadata_identifier: s.liveboardId, record_size: CFB_RECORD_SIZE, record_offset: 0 }),
        });
        recordApi({ scope: 'TS REST', method: 'POST', path: '/api/rest/2.0/metadata/liveboard/data', status: res.status });
        if (res.ok) contents = (await res.json()).contents ?? [];
      }
    } catch (_) { contents = []; }

    // Accumulate distinct values per column across every viz that contains it.
    const all = new Set();
    const valuesByCol = {};
    contents.forEach(c => {
      const cols = c.column_names ?? [];
      const rows = c.data_rows ?? [];
      cols.forEach((name, idx) => {
        all.add(name);
        const set = valuesByCol[name] || (valuesByCol[name] = new Set());
        rows.forEach(r => { const v = r[idx]; set.add(v === null || v === undefined ? '{Null}' : String(v)); });
      });
    });
    const sortVals = arr => [...arr].sort((a, b) => a === '{Null}' ? -1 : b === '{Null}' ? 1 : a.localeCompare(b, undefined, { numeric: true }));
    cfbAllColumns = [...all].sort();
    Object.keys(valuesByCol).forEach(name => { cfbValueCache[name] = sortVals(valuesByCol[name]); });
    // Keep the raw blocks so 'metric' sort can aggregate one column per value of another,
    // and flag numeric columns (≥80% parseable) as eligible metric columns.
    cfbContents = contents;
    cfbMetricCache = {};
    const isNumeric = vals => {
      let n = 0, t = 0;
      vals.forEach(v => { if (v === '{Null}') return; t++; if (Number.isFinite(Number(v))) n++; });
      return t > 0 && n / t >= 0.8;
    };
    cfbNumericCols = Object.keys(valuesByCol).filter(name => isNumeric([...valuesByCol[name]])).sort();
    // Date columns come back as epoch numbers (no type metadata in this API), so detect them
    // heuristically — a date-ish name plus at least one epoch-parseable value — and format for
    // display only. They're dropped from the metric list (summing epochs is meaningless).
    cfbDateCols = new Set(Object.keys(valuesByCol).filter(name =>
      CFB_DATE_NAME_RE.test(name) && [...valuesByCol[name]].some(v => cfbFmtDate(v) !== null)));
    cfbNumericCols = cfbNumericCols.filter(c => !cfbDateCols.has(c));
    cfbLoadedFor = s.liveboardId;
  })();
  try { await _cfbLoadPromise; } finally { _cfbLoadPromise = null; }
}

/** Discover all columns from the liveboard (now just ensures the single data load ran). */
async function cfbDiscoverColumns() { await cfbLoadData(); }

/** Build the "+ Add filter" button with an inline column picker. */
function cfbAddBtn(container) {
  const wrap = document.createElement('div'); wrap.className = 'cfb-add-wrap';
  const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'cfb-add-btn'; btn.textContent = '+ Add filter';
  const picker = document.createElement('div'); picker.className = 'cfb-picker'; picker.hidden = true;

  const addCol = async (col) => {
    picker.hidden = true;
    if (!col || cfbCols.includes(col)) return;
    cfbCols.push(col);
    const values = await cfbFetchValues(col);
    container.insertBefore(cfbBuildDropdown(col, values), wrap);
    persistCfb();
    renderInspector();
  };

  const populate = () => {
    picker.innerHTML = '';
    const unused = cfbAllColumns.filter(c => !cfbCols.includes(c));

    const search = document.createElement('input');
    search.className = 'cfb-pick-search'; search.type = 'text';
    search.placeholder = 'Search or type a column name…';

    const list = document.createElement('div'); list.className = 'cfb-pick-list';

    const renderList = q => {
      list.innerHTML = '';
      const trimmed = q.trim();
      const matches = unused.filter(c => !trimmed || c.toLowerCase().includes(trimmed.toLowerCase()));

      if (!matches.length && !unused.length && !trimmed) {
        const d = document.createElement('div'); d.className = 'cfb-pick-empty';
        d.textContent = cfbAllColumns.length ? 'All discovered columns in use' : 'No columns discovered yet';
        list.appendChild(d);
      }

      matches.forEach(col => {
        const item = document.createElement('div'); item.className = 'cfb-pick-item'; item.textContent = col;
        item.addEventListener('click', () => addCol(col));
        list.appendChild(item);
      });

      // If the typed text doesn't exactly match any discovered column, offer to add it anyway.
      // This handles liveboard filter chips (Country, Product Category, etc.) that appear as
      // filter tiles on the board but aren't in the visualization data columns.
      const exactMatch = cfbAllColumns.includes(trimmed) || cfbCols.includes(trimmed);
      if (trimmed && !exactMatch) {
        const custom = document.createElement('div');
        custom.className = 'cfb-pick-item cfb-pick-custom';
        // textContent throughout — `trimmed` is user input and must never be parsed as HTML.
        const icon = document.createElement('span'); icon.className = 'cfb-pick-custom-icon'; icon.textContent = '+';
        const strong = document.createElement('strong'); strong.textContent = trimmed;
        custom.append(icon, document.createTextNode(' Add "'), strong, document.createTextNode('" as filter column'));
        custom.addEventListener('click', () => addCol(trimmed));
        list.appendChild(custom);
      }
    };

    search.addEventListener('input', () => renderList(search.value));
    search.addEventListener('keydown', e => { if (e.key === 'Enter') { const t = search.value.trim(); if (t) addCol(t); } });
    renderList('');
    picker.append(search, list);
    setTimeout(() => search.focus(), 50);
  };

  btn.addEventListener('click', e => {
    e.stopPropagation();
    const wasOpen = !picker.hidden;
    document.querySelectorAll('.cfb-picker, .cfb-panel').forEach(p => { p.hidden = true; });
    if (!wasOpen) {
      populate(); picker.hidden = false;
      setTimeout(() => document.addEventListener('click', function h(ev) {
        if (!wrap.contains(ev.target)) { picker.hidden = true; document.removeEventListener('click', h); }
      }), 0);
    }
  });
  wrap.append(btn, picker);
  return wrap;
}

/**
 * Distinct values for a liveboard column. Served from the shared cache populated by
 * cfbLoadData() — only triggers the (single, deduped) data load if it hasn't run yet.
 */
async function cfbFetchValues(col) {
  if (cfbValueCache[col]) return cfbValueCache[col];
  await cfbLoadData();
  return cfbValueCache[col] || [];
}

/** Build one labeled multi-select dropdown for a column. */
function cfbBuildDropdown(colName, values) {
  const wrap = document.createElement('div');
  wrap.className = 'cfb-col'; wrap.dataset.column = colName;

  const label = document.createElement('div');
  label.className = 'cfb-col-label'; label.textContent = colName;

  const ms = document.createElement('div'); ms.className = 'cfb-ms';
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'cfb-toggle'; btn.textContent = 'All';

  const panel = document.createElement('div'); panel.className = 'cfb-panel'; panel.hidden = true;

  const updateToggleLabel = () => {
    const sel = cfbSelected[colName] || [];
    btn.textContent = !sel.length ? 'All' : sel.length === 1 ? cfbDisplayValue(colName, sel[0]) : `${sel.length} selected`;
    btn.classList.toggle('cfb-toggle--active', sel.length > 0);
  };

  if (!values.length) {
    const msg = document.createElement('div');
    msg.className = 'cfb-empty';
    msg.textContent = 'No values — column may not have a filter on this board';
    panel.appendChild(msg);
  } else {
    // Sort header: A→Z / Z→A / Custom (drag) / By measure. Lives at the top of the open panel.
    const sortHeader = document.createElement('div'); sortHeader.className = 'cfb-sort';
    const sortModes = [
      { key: 'asc', label: 'A→Z', title: 'Ascending' },
      { key: 'desc', label: 'Z→A', title: 'Descending' },
      { key: 'custom', label: 'Custom', title: 'Drag values to reorder' },
      { key: 'metric', label: 'By measure', title: 'Sort by an aggregate of another column' },
    ];
    const sortBtns = {};
    sortModes.forEach(m => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'cfb-sort-btn'; b.textContent = m.label; b.title = m.title;
      b.addEventListener('click', e => {
        e.stopPropagation();
        // First switch to custom seeds the order from whatever is currently displayed.
        if (m.key === 'custom' && !(cfbOrder[colName] || []).length) {
          cfbOrder[colName] = cfbSortValues(colName, values);
        }
        // First switch to metric seeds a sensible default (first measure column, descending).
        if (m.key === 'metric' && !cfbMetric[colName]) {
          cfbMetric[colName] = cfbDefaultMetric(colName);
        }
        cfbSort[colName] = m.key;
        Object.entries(sortBtns).forEach(([k, btnEl]) => btnEl.classList.toggle('cfb-sort-btn--active', k === m.key));
        renderMetricCfg();
        renderValues();
        persistCfb();
      });
      sortBtns[m.key] = b; sortHeader.appendChild(b);
    });
    const activeMode = cfbSort[colName] || 'asc';
    sortBtns[activeMode]?.classList.add('cfb-sort-btn--active');
    panel.appendChild(sortHeader);

    // Metric config row — only visible in 'By measure' mode: aggregation · column · direction.
    const metricCfg = document.createElement('div'); metricCfg.className = 'cfb-metric-cfg';
    panel.appendChild(metricCfg);
    // Explains the silent-failure case where the filter and measure never share a viz.
    const metricWarn = document.createElement('div'); metricWarn.className = 'cfb-metric-warn'; metricWarn.hidden = true;
    panel.appendChild(metricWarn);

    function renderMetricCfg() {
      metricCfg.innerHTML = '';
      metricWarn.hidden = true;
      if ((cfbSort[colName] || 'asc') !== 'metric') { metricCfg.hidden = true; return; }
      metricCfg.hidden = false;
      const m = cfbMetric[colName] || (cfbMetric[colName] = cfbDefaultMetric(colName));
      const measures = cfbMeasureCols(colName);
      if (!m.col && measures.length) m.col = measures[0];
      const metricIsDate = cfbDateCols.has(m.col);
      // 'sum' is meaningless on a date — coerce to 'max' (latest) when a date measure is chosen.
      if (metricIsDate && m.agg === 'sum') m.agg = 'max';

      // Aggregation options adapt to the measure type (date columns get latest/earliest/midpoint).
      const aggOptions = metricIsDate
        ? [['max', 'Latest'], ['min', 'Earliest'], ['avg', 'Midpoint'], ['count', 'Count']]
        : [['sum', 'Sum'], ['avg', 'Avg'], ['max', 'Max'], ['min', 'Min'], ['count', 'Count']];
      const aggSel = document.createElement('select'); aggSel.className = 'cfb-metric-sel';
      aggOptions.forEach(([v, l]) => {
        const o = document.createElement('option'); o.value = v; o.textContent = l; if (m.agg === v) o.selected = true; aggSel.appendChild(o);
      });
      aggSel.addEventListener('change', e => { e.stopPropagation(); m.agg = aggSel.value; persistCfb(); renderMetricCfg(); renderValues(); });

      const colSel = document.createElement('select'); colSel.className = 'cfb-metric-sel';
      colSel.style.display = m.agg === 'count' ? 'none' : '';
      if (!measures.length) {
        const o = document.createElement('option'); o.value = ''; o.textContent = '(no measure columns)'; colSel.appendChild(o); colSel.disabled = true;
      } else {
        measures.forEach(c => {
          const o = document.createElement('option'); o.value = c;
          o.textContent = cfbDateCols.has(c) ? `${c}  (date)` : c;
          if (m.col === c) o.selected = true; colSel.appendChild(o);
        });
      }
      // Re-render the config too: switching to/from a date column changes the aggregation list.
      colSel.addEventListener('change', e => { e.stopPropagation(); m.col = colSel.value; renderMetricCfg(); persistCfb(); renderValues(); });

      const dirBtn = document.createElement('button');
      dirBtn.type = 'button'; dirBtn.className = 'cfb-metric-dir';
      dirBtn.textContent = m.dir === 'asc' ? '↑ Low→High' : '↓ High→Low';
      dirBtn.title = 'Toggle sort direction';
      dirBtn.addEventListener('click', e => { e.stopPropagation(); m.dir = m.dir === 'asc' ? 'desc' : 'asc'; persistCfb(); renderMetricCfg(); renderValues(); });

      metricCfg.append(aggSel, colSel, dirBtn);

      // Coverage check: sort-by-measure can only correlate two columns that appear together in
      // some viz's result set. If they never co-occur the aggregate is empty and nothing reorders
      // — say so instead of failing silently. (Count always covers, so it's exempt.)
      if (m.agg !== 'count' && m.col) {
        const map = cfbMetricMap(colName, m.col, m.agg);
        const covered = values.filter(v => Number.isFinite(map[v])).length;
        if (!covered) {
          metricWarn.hidden = false;
          metricWarn.textContent = `No visualization on this liveboard shows “${colName}” together with “${m.col}”, so there's nothing to sort by. Add a viz or table containing both columns, or pick a measure that already shares a viz with this filter.`;
        } else if (covered < values.length) {
          metricWarn.hidden = false;
          metricWarn.textContent = `Only ${covered} of ${values.length} values share a viz with “${m.col}”; values without a match sort to the bottom.`;
        }
      }
    }
    renderMetricCfg();

    // The value list is rebuilt in place whenever the sort mode or order changes,
    // so the panel can stay open across re-sorts.
    const valuesWrap = document.createElement('div'); valuesWrap.className = 'cfb-values';
    panel.appendChild(valuesWrap);

    function renderValues() {
      valuesWrap.innerHTML = '';
      const draggable = (cfbSort[colName] || 'asc') === 'custom';
      const selected = cfbSelected[colName] || [];

      // Select All / Clear row
      const allRow = document.createElement('label'); allRow.className = 'cfb-item cfb-item--all';
      const allCb = document.createElement('input'); allCb.type = 'checkbox'; allCb.checked = selected.length === 0;
      const allSpan = document.createElement('span'); allSpan.textContent = 'All';
      allCb.addEventListener('change', () => {
        // "All" is the unfiltered reset state: clear every specific selection.
        // An empty selection means "no constraint" (see cfbApply). Checking an
        // individual value re-toggles "All" off via the value handler below.
        valuesWrap.querySelectorAll('.cfb-value-cb').forEach(cb => { cb.checked = false; });
        allCb.checked = true;
        cfbSelected[colName] = [];
        updateToggleLabel(); cfbApply();
      });
      allRow.append(allCb, allSpan); valuesWrap.appendChild(allRow);

      const ordered = cfbSortValues(colName, values);
      // In 'metric' mode, surface the aggregate beside each value as a badge.
      const mc = cfbMetric[colName];
      const metricMap = (cfbSort[colName] === 'metric' && mc && (mc.agg === 'count' || mc.col))
        ? cfbMetricMap(colName, mc.col, mc.agg) : null;
      // A date measure shows its aggregate (latest/earliest/midpoint) as a date — but 'count'
      // is a row count regardless of the measure type, so it stays a plain number.
      const badgeIsDate = metricMap && mc.agg !== 'count' && cfbDateCols.has(mc.col);
      const fmtBadge = n => (badgeIsDate ? (cfbFmtDate(Math.round(n)) || '—') : cfbFmtMetric(n));
      ordered.forEach(v => {
        const item = document.createElement('label'); item.className = 'cfb-item';
        if (draggable) {
          item.classList.add('cfb-item--draggable');
          item.draggable = true; item.dataset.value = v;
          const handle = document.createElement('span'); handle.className = 'cfb-drag'; handle.textContent = '⠿';
          handle.addEventListener('click', e => e.preventDefault()); // grip is drag-only, don't toggle the checkbox
          item.appendChild(handle);
        }
        const cb = document.createElement('input'); cb.type = 'checkbox'; cb.value = v; cb.className = 'cfb-value-cb';
        cb.checked = selected.includes(v);
        cb.addEventListener('change', () => {
          const checked = [...valuesWrap.querySelectorAll('.cfb-value-cb:checked')].map(c => c.value);
          cfbSelected[colName] = checked;
          allCb.checked = checked.length === 0;
          updateToggleLabel(); cfbApply();
        });
        const span = document.createElement('span'); span.className = 'cfb-item-label'; span.textContent = cfbDisplayValue(colName, v);
        item.append(cb, span);
        if (metricMap) {
          const badge = document.createElement('span'); badge.className = 'cfb-metric-val';
          badge.textContent = fmtBadge(metricMap[v]);
          item.appendChild(badge);
        }
        valuesWrap.appendChild(item);
      });

      if (draggable) wireDrag(valuesWrap, colName, renderValues);
      updateToggleLabel();
    }

    renderValues();
  }

  btn.addEventListener('click', e => {
    e.stopPropagation();
    const wasOpen = !panel.hidden;
    document.querySelectorAll('.cfb-panel').forEach(p => { p.hidden = true; });
    panel.hidden = wasOpen;
    if (!wasOpen) setTimeout(() => {
      document.addEventListener('click', function hide(ev) {
        if (!ms.contains(ev.target)) { panel.hidden = true; document.removeEventListener('click', hide); }
      });
    }, 0);
  });

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button'; removeBtn.className = 'cfb-remove'; removeBtn.title = `Remove ${colName}`;
  removeBtn.textContent = '×';
  removeBtn.addEventListener('click', () => {
    cfbCols = cfbCols.filter(c => c !== colName);
    delete cfbSelected[colName]; delete cfbValueCache[colName];
    delete cfbSort[colName]; delete cfbOrder[colName]; delete cfbMetric[colName];
    wrap.remove(); cfbApply(); renderInspector();
  });

  ms.append(btn, panel);
  wrap.append(label, ms, removeBtn);
  return wrap;
}

/**
 * Wire HTML5 drag-and-drop reordering onto a custom-sort value list. On drop it reads the
 * resulting DOM order, saves it as the column's custom order, persists, and re-renders to
 * normalize. Only the value rows (.cfb-item--draggable) move — the "All" row stays pinned.
 */
function wireDrag(valuesWrap, colName, rerender) {
  let dragging = null;
  valuesWrap.querySelectorAll('.cfb-item--draggable').forEach(item => {
    item.addEventListener('dragstart', e => {
      dragging = item; item.classList.add('cfb-dragging');
      e.dataTransfer.effectAllowed = 'move';
    });
    item.addEventListener('dragend', () => {
      item.classList.remove('cfb-dragging');
      if (!dragging) return;
      dragging = null;
      // Persist the new order from the DOM, then re-render to lock it in.
      cfbOrder[colName] = [...valuesWrap.querySelectorAll('.cfb-item--draggable')].map(el => el.dataset.value);
      persistCfb();
      rerender();
    });
  });
  valuesWrap.addEventListener('dragover', e => {
    e.preventDefault();
    if (!dragging) return;
    // Insert the dragged row before the first sibling whose midpoint is below the cursor.
    const rows = [...valuesWrap.querySelectorAll('.cfb-item--draggable:not(.cfb-dragging)')];
    const after = rows.find(row => {
      const box = row.getBoundingClientRect();
      return e.clientY < box.top + box.height / 2;
    });
    if (after) valuesWrap.insertBefore(dragging, after);
    else valuesWrap.appendChild(dragging);
  });
}

// Persist the custom filter bar into shared state so a link / reload reproduces it.
// Silent: no re-render needed, but it still writes localStorage + the URL hash.
function persistCfb() {
  setState({
    cfbCols: [...cfbCols],
    cfbSelected: { ...cfbSelected },
    cfbSort: { ...cfbSort },
    cfbOrder: { ...cfbOrder },
    cfbMetric: { ...cfbMetric },
  }, { silent: true });
}

/**
 * Aggregate a (numeric) metric column per distinct value of a filter column, from the raw
 * liveboard rows kept in cfbContents. Returns { value: number }. The two columns must
 * co-occur in the same data block (viz) to be correlatable; blocks without both are skipped.
 * 'count' ignores metricCol and just counts rows per value. Memoized in cfbMetricCache.
 */
function cfbMetricMap(filterCol, metricCol, agg) {
  const key = `${filterCol}|${metricCol}|${agg}`;
  if (cfbMetricCache[key]) return cfbMetricCache[key];
  const acc = {}; // value -> { sum, count, max, min }
  cfbContents.forEach(c => {
    const cols = c.column_names || [];
    const fi = cols.indexOf(filterCol);
    if (fi < 0) return;
    const mi = agg === 'count' ? -1 : cols.indexOf(metricCol);
    if (agg !== 'count' && mi < 0) return;
    (c.data_rows || []).forEach(r => {
      const k = r[fi] === null || r[fi] === undefined ? '{Null}' : String(r[fi]);
      const a = acc[k] || (acc[k] = { sum: 0, count: 0, max: -Infinity, min: Infinity });
      a.count++;
      if (agg !== 'count') {
        const n = Number(r[mi]);
        if (Number.isFinite(n)) { a.sum += n; if (n > a.max) a.max = n; if (n < a.min) a.min = n; }
      }
    });
  });
  const out = {};
  Object.entries(acc).forEach(([k, a]) => {
    out[k] = agg === 'count' ? a.count
      : agg === 'sum' ? a.sum
      : agg === 'avg' ? (a.count ? a.sum / a.count : 0)
      : agg === 'max' ? (a.max === -Infinity ? null : a.max)
      : agg === 'min' ? (a.min === Infinity ? null : a.min)
      : 0;
  });
  cfbMetricCache[key] = out;
  return out;
}

// A column whose NAME looks date/time-ish. Used (with an epoch value check) to decide which
// columns to render as dates, since the data API carries no per-column type metadata.
const CFB_DATE_NAME_RE = /(^|[^a-z])(date|time|day|month|year|quarter|qtr|week|timestamp|dt)([^a-z]|$)/i;

// Format an epoch value (seconds or milliseconds) as YYYY-MM-DD in UTC. Returns null if the
// raw value isn't an epoch-like integer (already-formatted strings fall through unchanged).
function cfbFmtDate(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return null;
  let ms;
  if (n >= 1e8 && n < 1e11) ms = n * 1000;        // epoch seconds (~1973–5138)
  else if (n >= 1e11 && n < 1e14) ms = n;          // epoch milliseconds
  else return null;
  const d = new Date(ms);
  if (isNaN(d.getTime())) return null;
  const pad = x => String(x).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

// Display label for a filter value. Date-named columns whose values are epoch numbers render as
// YYYY-MM-DD; everything else is shown verbatim. The underlying value used for filtering, sorting,
// and selection stays raw — only the visible label changes.
function cfbDisplayValue(colName, raw) {
  if (raw === '{Null}') return '{Null}';
  if (cfbDateCols.has(colName)) {
    const f = cfbFmtDate(raw);
    if (f) return f;
  }
  return raw;
}

// Compact number for the metric badge shown beside each value (e.g. 1.2M, 3.4K, 56).
function cfbFmtMetric(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  if (abs >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
  if (abs >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (abs >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

// Columns offerable as a "measure" to sort another filter by: numeric columns plus date columns
// (dates sort by latest/earliest/midpoint). Excludes the filter's own column.
function cfbMeasureCols(forCol) {
  const set = new Set([...cfbNumericCols, ...cfbDateCols]);
  set.delete(forCol);
  return [...set].sort();
}

// Seed config when a filter first switches to 'By measure': first available measure, descending.
// Date measures default to 'max' (latest) since 'sum' is meaningless for a date.
function cfbDefaultMetric(forCol) {
  const col = cfbMeasureCols(forCol)[0] || '';
  return { col, agg: col && cfbDateCols.has(col) ? 'max' : 'sum', dir: 'desc' };
}

/**
 * Order a column's values for display in its dropdown.
 *   'asc'/'desc' — natural (numeric-aware, case-insensitive) compare.
 *   'custom'     — the drag-defined sequence in cfbOrder[col]; any values not yet
 *                  placed (e.g. new data) fall to the end in natural ascending order.
 *   'metric'     — by an aggregate of another column (cfbMetric[col] = {col,agg,dir});
 *                  values with no metric (column absent / non-numeric) fall to the end.
 * Default (no mode set) is ascending.
 */
function cfbSortValues(colName, values) {
  const mode = cfbSort[colName] || 'asc';
  const natural = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
  if (mode === 'custom') {
    const order = cfbOrder[colName] || [];
    const placed = order.filter(v => values.includes(v));
    const extras = values.filter(v => !order.includes(v)).sort(natural);
    return [...placed, ...extras];
  }
  if (mode === 'metric') {
    const m = cfbMetric[colName];
    if (m && (m.agg === 'count' || m.col)) {
      const map = cfbMetricMap(colName, m.col, m.agg);
      const dir = m.dir === 'asc' ? 1 : -1;
      return [...values].sort((a, b) => {
        const av = map[a], bv = map[b];
        const aok = Number.isFinite(av), bok = Number.isFinite(bv);
        if (!aok && !bok) return natural(a, b);
        if (!aok) return 1;   // values without a metric sink to the bottom regardless of dir
        if (!bok) return -1;
        return av === bv ? natural(a, b) : (av - bv) * dir;
      });
    }
    // Not configured yet — show ascending until the user picks a metric column.
  }
  const sorted = [...values].sort(natural);
  return mode === 'desc' ? sorted.reverse() : sorted;
}

function cfbApply() {
  persistCfb();
  // Merge cfb selections with any Inspector runtime filters so neither overwrites the other. Send the
  // full combined set; pushRuntimeFilters clears any column that was applied before but is now removed
  // (UpdateRuntimeFilters appends, so a de-selected column stays on the board unless we clear it).
  const filters = buildParentRuntimeFilters().filter(f => f.columnName && f.values && f.values.length);
  // Diagnostic surface for the headless gate ONLY (same opt-in as enterDrill's __lastDrillFilters):
  // lets a probe assert the TYPES of what would be pushed without a live embed.
  if (window.__TS_PLAYGROUND_PROBE) window.__lastCfbFilters = filters;
  if (!currentEmbed) return;
  try {
    pushRuntimeFilters(filters);
    const cfbActive = Object.entries(cfbSelected).filter(([, v]) => v?.length);
    const desc = cfbActive.length ? cfbActive.map(([c, v]) => `${c}=[${v.join(',')}]`).join('; ') : 'cleared';
    logEvent('CustomFilter', desc);
    refreshCode(); // keep SDK Preview in sync with active filter selections
  } catch (e) { logEvent('CustomFilter', `✗ UpdateRuntimeFilters: ${e.message}`); }
}

// Export the current liveboard via the REST report API in the chosen format. Bakes in any
// active custom-filter-bar selections (override_filters) so the file matches what's on screen.
async function downloadCfbReport() {
  const s = getState();
  if (!s.host || !s.liveboardId) { toast('Connect and pick a liveboard first.'); return; }
  const btn = $('#cfb-export');
  const format = ($('#cfb-format')?.value || 'PDF').toUpperCase();
  const overrideFilters = Object.entries(cfbSelected)
    .filter(([, vals]) => vals && vals.length)
    .map(([col, vals]) => ({ column_name: col, values: vals }));

  if (btn) { btn.disabled = true; btn.textContent = '⬇ …'; }
  const done = showBusy(`Preparing ${format} download…`);
  logEvent('Export', `report/liveboard ${format} → ${s.liveboardId}${overrideFilters.length ? ` (${overrideFilters.length} override filter(s))` : ''}`);
  try {
    const res = await Discovery.downloadLiveboardReport(s.host, s.liveboardId, format, overrideFilters);
    if (!res.ok) {
      logEvent('Export', `✗ ${res.error}`);
      done();
      toast(res.status === 401 || res.status === 403 ? 'Not authorized — log in at the host or use a token.' : `${format} export failed: ${res.error}`);
      return;
    }
    saveBlob(res.blob, `liveboard-${s.liveboardId}.${res.ext}`);
    logEvent('Export', `✓ ${res.ext.toUpperCase()} downloaded`);
    done(`✓ ${res.ext.toUpperCase()} downloaded`, 'success');
  } catch (e) {
    logEvent('Export', `✗ ${e.message}`);
    done();
    toast(`${format} export failed: ${e.message}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '⬇ Export'; }
  }
}

// Inspector section: shows active filter columns + refresh.
function sectionCfbSetup() {
  const c = el('div', 'sec-body');
  c.appendChild(enumSelect('Layout', getState().cfbLayout,
    [{ value: 'default', label: 'ThoughtSpot header (default)' }, { value: 'host-header', label: 'Host header — title & tabs above filters' },
     { value: 'host-header-actions', label: 'Host header + actions — title, tabs & action buttons above filters' }],
    v => { setState({ cfbLayout: v }); hostHeaderSync(); render(); }));
  c.appendChild(el('div', 'sec-note', 'Host header keeps ThoughtSpot’s native filter chips, renders the title and tabs in this page, and hides the native tab bar (and, with actions, the native action row) with UNSTABLE internal CSS selectors (re-verify after TS upgrades). The Favorite star has no HostEvent, so it is dropped. Tip: hide "Select view" via Modify actions → PersonalizedViewsDropdown.'));
  c.appendChild(el('div', 'sec-note', 'Click "+ Add filter" in the bar above to add a column. Available columns are discovered from the liveboard data.'));

  if (cfbAllColumns.length) {
    const avail = el('div', 'sec-note');
    avail.innerHTML = `<strong>${cfbAllColumns.length}</strong> column${cfbAllColumns.length !== 1 ? 's' : ''} available · <strong>${cfbCols.length}</strong> active`;
    c.appendChild(avail);
  }

  if (cfbCols.length) {
    const chips = el('div', 'chips');
    [...cfbCols].forEach((col, i) => {
      const chip = el('span', 'chip'); chip.textContent = col; // col is a TS column name — not HTML
      const x = el('button', 'chip-x', '✕'); x.setAttribute('aria-label', `Remove ${col}`);
      x.addEventListener('click', () => {
        cfbCols.splice(i, 1);
        delete cfbSelected[col]; delete cfbValueCache[col];
        const node = document.querySelector(`#cfb-dropdowns [data-column="${CSS.escape(col)}"]`);
        if (node) node.remove();
        cfbApply(); renderInspector();
      });
      chip.appendChild(x); chips.appendChild(chip);
    });
    c.appendChild(chips);
  }

  const rebuild = el('button', 'sec-apply', '↻ Refresh values');
  rebuild.addEventListener('click', () => { cfbAllColumns = []; cfbValueCache = {}; cfbLoadedFor = ''; cfbBuild(); toast('Refreshing filter values…'); });
  c.appendChild(rebuild);

  // Q2 — last EmbedEvent.Save captured this session. ThoughtSpot has no server-side save
  // webhook, so this client event is how a host app learns a user saved inside the embed.
  const saveNote = el('div', 'sec-note');
  if (lastSaved) {
    // Build with textContent — name/guid come from the embed payload (untrusted).
    const t = lastSaved.at.toLocaleTimeString();
    const strong = el('strong'); strong.textContent = 'Last saved (EmbedEvent.Save):';
    saveNote.append(strong, document.createTextNode(` ${lastSaved.name || 'object'}`));
    if (lastSaved.guid) {
      const code = document.createElement('code'); code.textContent = lastSaved.guid;
      saveNote.append(document.createTextNode(' · '), code);
    }
    saveNote.append(document.createTextNode(` at ${t}`));
  } else {
    saveNote.textContent = 'No save captured yet. Edit & Save inside the embed — EmbedEvent.Save fires (there is no server-side save webhook).';
  }
  c.appendChild(saveNote);

  return accordion('Active filters', cfbCols.length, c, true);
}

// ── Custom action dispatcher (callback / url / writeback) ──────────────────────
const API_BASE = window.TS_API_BASE || '';

// EmbedEvent.FilterChanged fires when the user changes a filter inside the embed.
// Log it so the Event Log stays accurate; a full cfb UI reconciliation is not yet implemented.
window.__onFilterChanged = (payload) => {
  logEvent('FilterChanged', JSON.stringify(payload?.data ?? payload).slice(0, 300));
};

// init()'s auth event emitter reports session-level auth here (AuthStatus.FAILURE / SUCCESS),
// separate from per-embed EmbedEvent.AuthFailure. This is what fires when trusted auth mints a
// token but ThoughtSpot still won't establish the iframe session — the "REST works (green pill)
// but the embed shows TS's own 'Not logged in' page" case. FAILURE → show the styled overlay.
window.__onAuthStatus = (status, reason) => {
  if (status === 'FAILURE') {
    authFailed = true; // latch so a trailing Load event can't clear the overlay (see render onDone)
    logEvent('Auth', `⚠ Session not established${reason ? ` (${reason})` : ''} — ThoughtSpot rejected the embed login`);
    setOverlay('not-logged-in');
  } else if (status === 'SUCCESS') {
    if (authFailed) { authFailed = false; logEvent('Auth', 'Embed session established'); setOverlay('hidden'); }
  }
};

window.__onCustomAction = async (payload) => {
  const id = payload?.id ?? payload?.data?.id;
  logEvent('CustomAction', JSON.stringify(payload?.data ?? payload).slice(0, 200));
  // Synthetic Export menu action — run the REST export the host controls.
  if (id === '__export') { runExport(); return; }
  // "Customize Export" menu action — open the selection dialog so the user picks options first.
  if (id === '__export_customize') { openExportPicker(); return; }
  // TS-side Callback action: build the one-invoice-per-page PDF here from the viz's data.
  // (Created in the TS UI and scoped to the invoice viz — not injected by the SDK, so it
  // is not in customActionRegistry. payload.answerService gives us the underlying rows.)
  if (id === PDF_ACTION_ID) { await handleInvoicePdf(payload); return; }
  if (id === PDF2_ACTION_ID) { await handleInvoicePdf(payload, 'invoice'); return; }
  // "Download PDF (auto)" → detect Muze vs native charts, then route to the matching PDF builder.
  if (id === AUTO_PDF_ACTION_ID) { await handleAutoPdf(payload); return; }
  // "Date" primary button → open the host-side chooser (Today / On a specific date).
  if (id === DATE_ACTION_ID) { openDatePicker(); return; }
  // "Display by" primary button → host-side picker that switches the table/tab/parameter.
  if (id === DISPLAY_BY_ACTION_ID) { openDisplayByPicker(); return; }
  // Edit Columns: the Table view's own button opens the picker.
  if (id === COLS_ACTION_ID) { ccOpenDialog({ payload }); return; }
  // Drill-through demo: the column-scoped "View detail" action → host-rendered detail rows.
  if (id === DT_ACTION_ID) { await openDetailPanel(payload); return; }
  // Its "View payload" companion → show the full payload ThoughtSpot passed.
  if (id === PAYLOAD_ACTION_ID) { openPayloadPanel(payload); return; }
  // Audience builder: the TS-native button carries the clicked answer's session.
  if (id === AUD_ACTION_ID) { audRec('customAction'); await runAudience(payload?.answerService, 'the button on the answer'); return; }
  const reg = customActionRegistry[id];
  if (!reg) return;
  const row = extractRow(payload);
  // url/writeback/drill actions consume the CLICKED ROW's values. A row only exists when the action
  // fires at a data point — i.e. Target = Visualization (best with a context-menu position). A
  // PRIMARY + LIVEBOARD action has no clicked row, so placeholders resolve empty. Surface that as a
  // hint rather than silently opening a URL with blank {{…}} values.
  if (['url', 'writeback', 'drill'].includes(reg.type) && Object.keys(row).length === 0) {
    logEvent('CustomAction', `⚠ "${reg.label}" received no row data — set Target = Visualization (context menu) so the clicked row is passed.`);
  }
  if (reg.type === 'url' && reg.urlTemplate) {
    const url = reg.urlTemplate.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, c) => encodeURIComponent(row[c.trim()] ?? ''));
    // Scheme guard on the FINAL url (after placeholder substitution) — this is the trust boundary.
    const safe = safeNavUrl(url);
    if (!safe) {
      logEvent('CustomAction', `⚠ "${reg.label}" blocked — a URL action must resolve to a plain http(s) URL.`);
      toast('Blocked: this URL action does not resolve to an http(s) URL.');
      return;
    }
    window.open(safe, '_blank', 'noopener');
  } else if (reg.type === 'writeback') {
    try { const res = await fetch(`${API_BASE}/api/writeback`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: id, row }) }); recordApi({ scope: 'playground', method: 'POST', path: '/api/writeback', status: res.status }); const d = await res.json(); logEvent('Writeback', res.ok ? `✓ ${d.ticketId}` : `✗ ${d.error}`); }
    catch (e) { logEvent('Writeback', `✗ ${e.message} — is the Node server running?`); }
  } else if (reg.type === 'drill') {
    // Drill-down with filters carried over: parent (filter-bar + runtime) filters PLUS the
    // clicked point's dimensional attributes, re-rendered at a curated detail liveboard.
    if (!reg.drillLiveboardId) { toast('This drill action has no target liveboard GUID set.'); return; }
    const merged = [...buildParentRuntimeFilters(), ...clickedAttributes(payload)];
    enterDrill(reg.drillLiveboardId, merged);
  }
};

// "View payload" — show the raw EmbedEvent.CustomAction payload in a slide-over, with a Copy button.
// The JSON comes from ThoughtSpot, so it goes into the DOM via textContent only.
function openPayloadPanel(payload) {
  document.getElementById('payload-modal')?.remove();
  let json;
  try { json = JSON.stringify(payload, null, 2); } catch (e) { json = `Could not serialize payload: ${e.message}`; }

  const modal = el('div', 'modal'); modal.id = 'payload-modal';
  const scrim = el('div', 'modal-scrim');
  const panel = el('div', 'modal-panel modal-panel--wide');
  const close = () => { modal.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  scrim.addEventListener('click', close);
  document.addEventListener('keydown', onKey);

  const head = el('div', 'modal-head');
  const htxt = el('div');
  htxt.appendChild(el('div', 'modal-title', 'Custom action payload'));
  htxt.appendChild(el('div', 'modal-sub', 'Everything EmbedEvent.CustomAction passed to the host when the action was clicked.'));
  const xbtn = el('button', 'modal-close', '✕'); xbtn.type = 'button'; xbtn.addEventListener('click', close);
  head.append(htxt, xbtn);

  const body = el('div', 'modal-body');
  const pre = el('pre', 'payload-json'); pre.textContent = json;
  body.appendChild(pre);

  const foot = el('div', 'modal-foot');
  const copy = el('button', 'sec-apply', 'Copy JSON'); copy.type = 'button';
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(json); toast('Payload copied.'); }
    catch (_) { toast('Copy failed — select the text and copy it manually.'); }
  });
  const done = el('button', 'sec-apply ghost', 'Close'); done.type = 'button'; done.addEventListener('click', close);
  foot.append(done, copy);

  panel.append(head, body, foot);
  modal.append(scrim, panel);
  document.body.appendChild(modal);
}

// ── Audience builder (Spotter → audience) ─────────────────────────────────────
// A Spotter answer becomes an "audience" two ways: DYNAMIC (its search tokens + model id, re-run on
// demand so RLS and fresh data apply) and STATIC (the unique ID list right now). Both come from the
// answer's AnswerService — the native button's payload carries the clicked answer's session; the host
// button asks the embed for the latest one (embed.getAnswerService()). Neither needs the answer saved.
let audHasAnswer = false;   // an answer has rendered in this embed → the host button is usable
let audLastPrompt = '';     // the last question asked (SpotterQueryTriggered), for the panel header
let audBusy = false;
// Light the Audience rows in APIs Used as each call fires (same key shape as recordApi).
const audRec = (k, status) => { const a = AUD_API[k]; if (a) recordApi({ scope: a.scope, method: a.method, path: a.path, status }); };
const AUD_MAX_IDS = 50_000; // fetchAllRows' own ceiling; reported as truncated past it

let audAnswerPrompt = ''; // the question behind the LATEST finished answer (what the host button reads)

function audSetBar(ready, hintText) {
  const b = document.getElementById('aud-create');
  if (b) { b.disabled = !ready; b.title = ready ? 'Create an audience from the latest Spotter answer' : 'Waiting for a Spotter answer'; }
  const hint = document.getElementById('aud-hint');
  if (hint) hint.textContent = hintText;
}
// EmbedEvent.Data fires when an answer's data lands → the latest answer is complete.
// Its top-level `vizId` is the ONLY id getAnswerService() honours in Spotter (verified live: with no
// vizId, or a visualizations[].id, it returns the conversation's FIRST answer).
let audLatestVizId = '';
window.__onData = (payload, section) => {
  if (section !== 'spotter-audience') return;
  audRec('data');
  audLatestVizId = String((payload?.data ?? payload)?.vizId || '');
  audHasAnswer = true;
  audAnswerPrompt = audLastPrompt;
  audSetBar(true, 'Answer ready. Click Create audience here, or on the answer itself.');
};
// A new question was sent: until its answer lands, "latest answer" would still be the PREVIOUS one,
// so the host button is disabled (it would otherwise hand over the old audience under the new prompt).
window.__onSpotterQuery = (p) => {
  audRec('queryTriggered');
  audLastPrompt = String(p?.prompt ?? '').slice(0, 500);
  audHasAnswer = false;
  audSetBar(false, 'Spotter is answering…');
};
// Text-only reply: only the hint changes (never disables) — if a data answer also lands, Data wins.
window.__onSpotterText = () => {
  audRec('spotterData');
  if (audHasAnswer) return;
  const hint = document.getElementById('aud-hint');
  if (hint) hint.textContent = 'Spotter replied in text, with no table to build an audience from. Ask for a list.';
};

function audienceBarSync() {
  const on = getState().section === 'spotter-audience';
  let bar = document.getElementById('aud-bar');
  if (!on) { bar?.remove(); return; }
  audHasAnswer = false; audLastPrompt = ''; audAnswerPrompt = ''; audLatestVizId = '';
  bar?.remove();
  bar = el('div', 'cfb aud-bar'); bar.id = 'aud-bar';
  const head = el('span', 'cfb-heading'); head.textContent = 'Audience builder';
  const hint = el('span', 'aud-hint'); hint.id = 'aud-hint';
  hint.textContent = 'Ask Spotter for a list, e.g. “unique list of products sold in Michigan”.';
  const btn = el('button', 'cfb-export aud-create'); btn.id = 'aud-create'; btn.type = 'button';
  btn.textContent = 'Create audience'; btn.disabled = true; btn.title = 'Ask Spotter a question first';
  btn.addEventListener('click', () => runAudience(null, 'the host button'));
  bar.append(head, hint, btn);
  const area = document.getElementById('embed-area');
  area?.parentNode?.insertBefore(bar, area);
}

async function runAudience(svcIn, via) {
  if (audBusy) return;
  const s = getState();
  audBusy = true;
  const done = showBusy('Building the audience…');
  try {
    logEvent('Audience', `Create audience clicked (${via})`);
    let svc = svcIn;
    // The native button belongs to the answer that was clicked (maybe an older one), so only the host
    // path — which always reads the latest finished answer — can name the question behind it.
    const prompt = svc?.getSQLQuery ? '' : audAnswerPrompt;
    if (!svc?.getSQLQuery) {
      if (!audHasAnswer) throw new Error('Spotter is still answering — wait for the answer');
      if (!currentEmbed?.getAnswerService) throw new Error('no Spotter embed is rendered');
      if (!audLatestVizId) throw new Error('the latest answer carried no vizId');
      svc = await currentEmbed.getAnswerService(audLatestVizId);
      audRec('getAnswerService');
      logEvent('Audience', `embed.getAnswerService('${audLatestVizId}') → session for the latest answer`);
    }
    const tml = await svc.getTML(); audRec('getTML');
    const ans = tml?.answer || {};
    const tokens = String(ans.search_query || '');
    const modelName = String(ans.tables?.[0]?.name || '');
    const modelId = (discovered.worksheets || []).find(w => w.name === modelName)?.id || s.worksheetId || '';
    logEvent('Audience', `Search tokens: ${tokens || '(none)'}`);
    let sql = '';
    try { sql = String(await svc.getSQLQuery() || ''); audRec('getSQL'); logEvent('Audience', `SQL: ${sql.length} chars`); }
    catch (e) { sql = ''; logEvent('Audience', `✗ getSQLQuery: ${e.message}`); }
    let rows, schema, truncated;
    ({ rows, schema, truncated } = await fetchAllRows(svc)); audRec('fetchData');
    // An audience is a list of IDs, so use the first ATTRIBUTE column. An answer with none (e.g. a
    // "unique count" headline) is flagged rather than handed over as if its number were an ID.
    const attr = schema.find(c => /ATTRIBUTE/i.test(String(c.type || '')));
    const column = attr?.name || schema[0]?.name || Object.keys(rows[0] || {})[0] || '';
    const noAttr = !attr && schema.some(c => /MEASURE/i.test(String(c.type || '')));
    const ids = [...new Set(rows.map(r => r[column]).filter(v => v != null && v !== '').map(String))];
    logEvent('Audience', `${truncated || noAttr ? '⚠' : '✓'} ${ids.length} unique ${column || 'value'}(s) from ${rows.length} row(s)${truncated ? ' (truncated)' : ''}${noAttr ? ' — the answer has no ID (attribute) column' : schema.length > 1 ? ` — answer has ${schema.length} columns, using “${column}”` : ''}`);
    done(noAttr ? '⚠ No ID column in this answer' : '✓ Audience ready', noAttr ? 'warn' : 'success');
    openAudiencePanel({ prompt, tokens, modelName, modelId, sql, column, ids, truncated, noAttr, colCount: schema.length, host: s.host });
  } catch (e) {
    console.error('Audience failed', e);
    logEvent('Audience', `✗ ${e.message}`);
    done();
    toast(`Create audience failed: ${e.message}`);
  } finally { audBusy = false; }
}

// One titled block with a <pre> and a Copy button. All text is TS-derived → textContent only.
function audBlock(title, sub, text, copyLabel) {
  const wrap = el('section', 'aud-sec');
  const h = el('div', 'aud-sec-head');
  const t = el('div'); t.appendChild(el('div', 'aud-sec-title')).textContent = title;
  if (sub) t.appendChild(el('div', 'modal-sub')).textContent = sub;
  const copy = el('button', 'sec-apply ghost aud-copy'); copy.type = 'button'; copy.textContent = copyLabel || 'Copy';
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(text); toast('Copied.', 'success'); }
    catch (_) { toast('Copy failed — select the text and copy it manually.'); }
  });
  h.append(t, copy);
  const pre = el('pre', 'payload-json aud-pre'); pre.textContent = text;
  wrap.append(h, pre);
  return { wrap, pre };
}

function openAudiencePanel(a) {
  document.getElementById('payload-modal')?.remove();
  const modal = el('div', 'modal'); modal.id = 'payload-modal'; modal.classList.add('aud-modal');
  const scrim = el('div', 'modal-scrim');
  const panel = el('div', 'modal-panel modal-panel--wide');
  const close = () => { modal.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  scrim.addEventListener('click', close);
  document.addEventListener('keydown', onKey);

  const head = el('div', 'modal-head');
  const htxt = el('div');
  htxt.appendChild(el('div', 'modal-title')).textContent = 'Audience';
  htxt.appendChild(el('div', 'modal-sub')).textContent = a.prompt ? `From the latest answer, to “${a.prompt}”` : 'From the answer you clicked';
  const xbtn = el('button', 'modal-close'); xbtn.textContent = '✕'; xbtn.type = 'button'; xbtn.addEventListener('click', close);
  head.append(htxt, xbtn);

  const body = el('div', 'modal-body aud-body');
  // 1. Dynamic: the query, re-runnable later (fresh data, the viewer's RLS).
  const restCall = `POST /api/rest/2.0/searchdata\n${JSON.stringify({ logical_table_identifier: a.modelId, query_string: a.tokens, record_size: 100000 }, null, 2)}`;
  const dyn = audBlock('Dynamic audience: search tokens + model',
    `Store this and re-run it whenever the audience is used. Model: ${a.modelName || '(unknown)'}`,
    `Tokens:   ${a.tokens}\nModel ID: ${a.modelId}\n\n${restCall}`, 'Copy query');
  const rerun = el('button', 'sec-apply aud-rerun'); rerun.type = 'button'; rerun.textContent = 'Re-run tokens now';
  const rerunOut = el('div', 'modal-sub aud-rerun-out');
  rerun.addEventListener('click', async () => {
    rerun.disabled = true; rerunOut.textContent = 'Running searchdata…';
    const r = await Discovery.searchDataPage(a.host, { queryString: a.tokens, modelId: a.modelId, size: 100000 });
    rerun.disabled = false;
    if (!r.ok) { rerunOut.textContent = `searchdata failed: ${r.error}`; logEvent('Audience', `✗ re-run: ${r.error}`); return; }
    rerunOut.textContent = `searchdata returned ${r.returned} of ${r.totalRows} row(s) just now (columns: ${r.columns.join(', ')}).`;
    logEvent('Audience', `✓ re-run via searchdata: ${r.returned}/${r.totalRows} row(s)`);
  });
  const rr = el('div', 'aud-rerun-row'); rr.append(rerun, rerunOut);
  dyn.wrap.appendChild(rr);
  // 2. SQL — what ThoughtSpot generated for the warehouse.
  const sqlB = audBlock('Generated SQL', 'What ThoughtSpot sent to the warehouse for this answer.', a.sql || '(SQL unavailable for this answer)', 'Copy SQL');
  // 3. Static: the ID list as of now.
  const idSub = a.noAttr
    ? `⚠ This answer has no ID column (“${a.column}” is a measure). Ask Spotter for a list, e.g. “unique list of …”.`
    : `${a.ids.length.toLocaleString()} unique value(s) of “${a.column}”, as of now${a.truncated ? ' — TRUNCATED at the fetch ceiling' : ''}${a.colCount > 1 ? ` · the answer has ${a.colCount} columns; using “${a.column}”` : ''}`;
  const stat = audBlock(a.noAttr ? 'Static audience: no IDs' : `Static audience: ${a.ids.length.toLocaleString()} ID${a.ids.length === 1 ? '' : 's'}`, idSub, a.ids.join('\n'), 'Copy IDs');
  stat.pre.classList.add('aud-ids');
  dyn.wrap.dataset.aud = 'dynamic'; sqlB.wrap.dataset.aud = 'sql'; stat.wrap.dataset.aud = 'static'; // API hints
  body.append(dyn.wrap, sqlB.wrap, stat.wrap);

  const foot = el('div', 'modal-foot');
  const csv = el('button', 'sec-apply ghost'); csv.type = 'button'; csv.textContent = 'Download CSV'; csv.dataset.aud = 'csv';
  csv.addEventListener('click', () => {
    const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
    const blob = new Blob([[q(a.column), ...a.ids.map(q)].join('\n')], { type: 'text/csv' });
    const u = URL.createObjectURL(blob); const link = document.createElement('a');
    link.href = u; link.download = 'audience.csv'; link.click(); setTimeout(() => URL.revokeObjectURL(u), 1000);
  });
  const doneB = el('button', 'sec-apply'); doneB.type = 'button'; doneB.textContent = 'Done'; doneB.addEventListener('click', close);
  foot.append(csv, doneB);
  panel.append(head, body, foot);
  modal.append(scrim, panel);
  document.body.appendChild(modal);
}

// The snippet the code view appends for the Audience builder (after `const embed = …`).
function audienceCodeLines() {
  return [
    '',
    '// Audience builder: the "Create audience" button on each Spotter answer hands your app its query + data.',
    '// payload.answerService is the CLICKED answer\'s session — the answer does not need to be saved.',
    'embed.on(EmbedEvent.CustomAction, async (payload) => {',
    "  if (payload.data?.id !== 'create-audience') return;",
    '  const svc = payload.answerService;',
    '  const { answer } = await svc.getTML();',
    '  const tokens = answer.search_query;          // DYNAMIC audience: re-run later via POST /api/rest/2.0/searchdata',
    '  const sql = await svc.getSQLQuery();         // the SQL ThoughtSpot generated',
    '  const { columns, data } = await svc.fetchData(0, 10000); // STATIC audience: the ID list right now',
    '  // createAudience({ tokens, sql, columns, data }) — your own API',
    '});',
  ];
}

// Invoice "Download PDF" — paginate the viz behind the action, group rows into invoices, and
// build the multi-page PDF (one invoice per page) with the verbatim builder from invoice-pdf.js.
// variant 'invoice' = "Download invoice pdf 2" (grouped by Invoice Number, invoice layout).
// variant 'auto' = "Download PDF (auto)": the layout is picked from the tile's columns (an Invoice
// Number column → invoice layout, else the statement layout). vizId = the tile to read (optional).
async function handleInvoicePdf(payload, variant = 'statement', vizId = '') {
  const auto = variant === 'auto';
  let inv = variant === 'invoice';
  let label = auto ? 'Download PDF (auto)' : inv ? 'Download invoice PDF 2' : 'Download invoice PDF';
  const done = showBusy('Preparing PDF download…');
  try {
    const svc = await resolveAnswerService(payload, vizId);
    if (!svc) {
      logEvent('CustomAction', `✗ ${label} — could not obtain an answer session for the viz (see console)`);
      done();
      toast(`${label}: no data session available — see console.`);
      return;
    }
    const { rows, schema, truncated } = await fetchAllRows(svc);
    if (auto) {
      const names = schema.length ? schema.map(c => String(c.name)) : Object.keys(rows[0] || {});
      inv = names.some(n => /\binvoice\s*(number|no\b|#)/i.test(n));
      label = `Download PDF (auto, ${inv ? 'invoice' : 'statement'} layout)`;
    }
    const file = inv ? 'invoices.pdf' : 'sales-statements.pdf';
    const docs = (inv ? groupInvoices : groupStatements)(rows, schema, { truncated });
    if (!docs.length) {
      logEvent('CustomAction', `✗ ${label} — 0 rows returned from the viz`);
      done();
      toast(`${label}: no rows to export.`);
      return;
    }
    (inv ? downloadInvoicesPdf : downloadStatementsPdf)(docs);
    // A capped row set means every printed Total understates the real one — say so in the log AND to
    // the user's face. A green "PDF downloaded" over a partial financial document is the failure mode.
    const rowNote = `${rows.length} row(s)${truncated ? ' (TRUNCATED at the export ceiling — totals are partial)' : ''}`;
    logEvent('CustomAction', `${truncated ? '⚠' : '✓'} ${label} — ${docs.length} ${inv ? 'invoice' : 'statement'}(s) from ${rowNote} → ${file}`);
    // Invoice layout only: line amounts that aren't numbers are left out of Amount Due (and flagged
    // on the page). Same rule as truncation — never a green "downloaded" over an understated total.
    const badAmounts = inv ? docs.reduce((n, d) => n + (d.badAmounts || 0), 0) : 0;
    if (badAmounts) {
      logEvent('CustomAction', `⚠ ${label} — ${badAmounts} line amount(s) were not numbers and are excluded from Amount Due`);
      done('⚠ PDF downloaded — partial', 'warn');
      toast(`${label}: ${badAmounts} line amount(s) were not numbers, so they are NOT in the Amount Due. Each affected invoice says so on the page.${truncated ? ' The export was also capped at the row limit, so totals are partial for that reason too.' : ''}`, 'error');
    } else if (truncated) {
      done('⚠ PDF downloaded — partial', 'warn');
      toast(`${label}: the viz has more rows than the export ceiling. The PDF covers the first ${rows.length.toLocaleString()} rows only, so its totals are PARTIAL — filter the viz down for a complete ${inv ? 'invoice' : 'statement'}.`, 'error');
    } else {
      done('✓ PDF downloaded', 'success');
    }
  } catch (e) {
    console.error('Invoice PDF export failed', e);
    logEvent('CustomAction', `✗ ${label} failed — ${e.message}`);
    done();
    toast(`${label} failed — see console.`);
  }
}

// Chart types routed to the client-side PDF: a Muze Studio chart renders in its own nested iframe,
// so it gets the PDF built from the tile's rows instead. Matched on the TML's explicit chart.type
// ONLY — `custom_chart_config` is NOT a signal: native ADVANCED_PIVOT_TABLE tiles carry it too.
const CUSTOM_CHART_TYPES = new Set(['MUZE_STUDIO']);
// The Liveboard TML's Muze tiles → [{ vizId, name }]. A tile toggled to table view
// (display_mode TABLE_MODE) shows ThoughtSpot's own table, so it isn't counted.
function customChartTiles(liveboard) {
  return (liveboard?.visualizations || []).filter((v) => {
    const a = v?.answer, ch = a?.chart;
    if (!ch || a.display_mode === 'TABLE_MODE') return false;
    return CUSTOM_CHART_TYPES.has(String(ch.type || '').toUpperCase());
  }).map((v) => ({ vizId: String(v.viz_guid || ''), name: String(v.answer?.name || v.id || 'Untitled') }));
}

// "Download PDF (auto)" — one button, two PDF engines. Reads the Liveboard TML at click time (not the
// cache: the board may have been edited since) and routes:
//   • any Muze/custom-chart tile → client-side PDF from the first such tile's rows (handleInvoicePdf,
//     layout picked from its columns). Native tiles on the same board are not in that PDF — logged.
//   • native charts only → the server-side report/liveboard PDF with the configured export options.
//   • TML unreadable (no export right / CORS) → the server PDF, with the reason logged.
async function handleAutoPdf(payload) {
  const s = getState();
  const label = 'Download PDF (auto)';
  if (!s.host || !s.liveboardId) { toast('Connect and pick a liveboard first.'); return; }
  const serverPdf = () => performReportExport({ ...(s.exportOpts || {}), format: 'PDF' });
  const r = await Discovery.exportLiveboardTml(s.host, s.liveboardId);
  if (!r.ok) {
    logEvent('CustomAction', `⚠ ${label} — couldn't read the Liveboard TML (${r.error}); can't tell Muze from native charts, using the server PDF`);
    await serverPdf();
    return;
  }
  const custom = customChartTiles(r.liveboard);
  const total = (r.liveboard.visualizations || []).length;
  if (!custom.length) {
    logEvent('CustomAction', `${label} — ${total} tile(s), all native charts → server PDF (report/liveboard)`);
    await serverPdf();
    return;
  }
  const pick = custom[0];
  const others = total - custom.length;
  logEvent('CustomAction', `${label} — Muze/custom chart “${pick.name}” detected → client-side PDF from its rows`
    + (custom.length > 1 ? ` (${custom.length - 1} more custom tile(s) not included)` : '')
    + (others ? ` (${others} native tile(s) not included — use the native Download for those)` : ''));
  await handleInvoicePdf(payload, 'auto', pick.vizId);
}

// Get an AnswerService with a real answer SESSION for the invoice viz.
// A liveboard-level CustomAction (like ours) arrives WITHOUT a session, so payload.answerService
// is inert (fetchData throws on the empty session). The SDK's documented fix for liveboards is
// embed.getAnswerService(vizId), which round-trips HostEvent.GetAnswerSession to mint a session
// for a specific viz. We pull candidate viz ids from the payload's liveboard metadata and use the
// first one whose session can actually fetch data.
async function resolveAnswerService(payload, preferVizId = '') {
  // 1) If the event already carries a usable session, use it as-is (viz-context invocation) —
  // unless the caller named a specific tile (the auto PDF action knows which tile is the Muze one).
  const fromEvent = payload?.answerService || payload?.data?.answerService;
  if (!preferVizId && fromEvent && fromEvent.getSession?.()?.sessionId) return fromEvent;

  if (!currentEmbed?.getAnswerService) {
    console.warn('[invoice-pdf] no embed.getAnswerService available');
    return fromEvent || null;
  }

  // 2) Otherwise mint a session for the invoice viz. Collect candidate ids from the payload.
  const d = payload?.data ?? payload ?? {};
  const containers = d.pinboardDetails?.containers || [];
  const ids = preferVizId ? [preferVizId] : [];
  containers.forEach((c) => { [c.id, c.refVizId, c.answerId].forEach((x) => { if (x && !ids.includes(x)) ids.push(x); }); });
  ids.push(undefined); // last resort: let the host pick (works when the board has one viz)

  for (const vizId of ids) {
    try {
      const svc = await currentEmbed.getAnswerService(vizId);
      const sid = svc?.getSession?.()?.sessionId;
      if (sid) return svc;
      console.warn(`[invoice-pdf] getAnswerService(${vizId ?? 'no-vizId'}) returned no session`);
    } catch (e) {
      console.warn(`[invoice-pdf] getAnswerService(${vizId ?? 'no-vizId'}) failed:`, e?.message || e);
    }
  }
  return null;
}

// EmbedEvent.Save — ThoughtSpot has no server-side "saved" webhook, so this client event is
// how a host app reacts to a user saving inside the embed (e.g. sync the new object).
window.__onSave = (payload) => {
  const d = payload?.data ?? payload ?? {};
  const guid = d.liveboardId || d.answerId || d.vizId || d.id || d.metadata_id || '';
  const name = d.name || d.liveboardName || d.answerName || '';
  lastSaved = { name, guid, at: new Date() };
  logEvent('Save', `${name || 'object'}${guid ? ' · ' + guid : ''} saved — no server webhook exists; this is the client-side signal.`);
  toast(`Saved${name ? ': ' + name : ''} — captured via EmbedEvent.Save`);
  // Refresh the Custom Liveboard inspector so the "last saved" note updates live.
  if (getState().section === 'liveboard-custom') renderInspector();
};

function extractRow(payload) {
  const row = {}; const visit = n => { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) return n.forEach(visit); const c = n.column?.name ?? n.columnName; if (c && ('value' in n || 'dataValue' in n)) row[c] = n.value ?? n.dataValue; Object.keys(n).forEach(k => k !== 'column' && visit(n[k])); };
  visit(payload?.data ?? payload); return row;
}

// ── Drill-down carry-over (Q4) ────────────────────────────────────────────────
// A custom-filter-bar selection as a runtime filter. A plain date-named column (CFB_DATE_NAME_RE, every
// value an epoch; ms → s) becomes NUMBER UTC epoch seconds — coerced here, at trigger time, because
// cfbSelected stays STRINGS (state.js keeps it so across links/reloads). Bucket-wrapped display names
// (Month(...), Day(...)) are deliberately passed through untouched until their wire format is verified
// live (see BACKLOG S51). A {Null} mixed into a date selection still falls back to strings. Shared by
// the live push and the SDK-code generator so the two cannot diverge.
function cfbRuntimeFilter(col, vals) {
  if (dtBucket(col).bucket) return { columnName: col, operator: RuntimeFilterOp.IN, values: vals };
  return dtCarryFilter(col, vals);
}
// Parent filters = the website-native filter bar (cfbSelected) + any applied runtime filters.
function buildParentRuntimeFilters() {
  const s = getState();
  const fromCfb = Object.entries(cfbSelected)
    .filter(([, v]) => v && v.length)
    .map(([col, vals]) => cfbRuntimeFilter(col, vals));
  const fromActive = (s.activeFilters || [])
    .map(f => ({ columnName: f.columnName, operator: RuntimeFilterOp[f.opKey] ?? RuntimeFilterOp.IN, values: dateAwareValues(f) }));
  return [...fromActive, ...fromCfb];
}

/**
 * Every point-ish object a payload might carry, most specific first. `contextMenuPoints` is an
 * OBJECT ({clickedPoint, selectedPoints}) on a table right-click and an ARRAY on other surfaces —
 * both shapes observed live, so handle both rather than guessing one.
 */
function clickedPoints(payload) {
  const d = payload?.data ?? payload ?? {};
  const cmp = d.contextMenuPoints;
  return [
    d.clickedPoint,
    Array.isArray(cmp) ? cmp[0] : cmp?.clickedPoint,
    Array.isArray(cmp) ? cmp[1] : cmp?.selectedPoints?.[0],
    d.selectedPoints?.[0],
  ].filter(Boolean);
}

// Pull the clicked point's *dimensional* attributes (not measures) across SDK payload shapes.
// On a TABLE right-click ThoughtSpot reports the clicked MEASURE in selectedMeasures and leaves
// selectedAttributes EMPTY — the row's attribute values arrive in `deselectedAttributes`
// (verified live on 26.8.0.cl: Employee Name='Avery Example', Territory='Pacific'). Without that
// fallback a table action produces no scope at all and the detail query returns the whole model.
// The fallback only applies when selectedAttributes is empty, so chart clicks are unaffected.
let dtDroppedAttrs = [];   // attribute columns the last click carried as {Null} — see dtSummaryLine

function clickedAttributes(payload) {
  for (const p of clickedPoints(payload)) {
    const attrs = (p.selectedAttributes?.length ? p.selectedAttributes : p.deselectedAttributes) || [];
    const out = [];
    const dropped = [];
    attrs.forEach(a => {
      const name = a?.column?.name ?? a?.columnName;
      const val = a?.value ?? a?.dataValue;
      if (name == null) return;
      if (val != null && val !== '' && val !== '{Null}') {
        out.push({ columnName: name, operator: RuntimeFilterOp.IN, values: [String(val)] });
      } else {
        // An empty attribute cannot be turned into a filter, but dropping it SILENTLY widens the
        // detail query without saying so — surface it on the summary line instead.
        dropped.push(String(name));
      }
    });
    if (out.length) { dtDroppedAttrs = dropped; return out; }
  }
  dtDroppedAttrs = [];
  return [];
}

// Render the curated drill liveboard in place, carrying the merged filters; show a Back bar.
function enterDrill(drillId, filters) {
  // The detail panel belongs to the board we are leaving. render() closes it for exactly this
  // reason (see its dtClosePanel call); without this the panel stays mounted over the DETAIL
  // Liveboard and an in-flight dtFetchPage legitimately writes into it (dt is still `mine`).
  dtClosePanel();
  drillParent = { liveboardId: getState().liveboardId };
  // Diagnostic surface for the headless gate ONLY: it lets a probe assert the carried values' TYPES
  // (date epochs must be NUMBERS) without rendering a real embed. Gated on an explicit opt-in so a
  // normal session never parks RLS-scoped cell values on `window`; exitDrill clears it.
  if (window.__TS_PLAYGROUND_PROBE) window.__lastDrillFilters = filters;
  const cfb = $('#custom-filter-bar'); if (cfb) cfb.hidden = true;   // the bar's columns belong to the parent board
  applyConfig();
  if (currentEmbed) { try { currentEmbed.destroy(); } catch (_) {} currentEmbed = null; }
  const cfg = buildConfig(); cfg.liveboardId = drillId;
  $('#loading-sub').textContent = `Drill-down → ${drillId}`;
  setOverlay('loading');
  flowReset('liveboard');
  showDrillBar(drillId, filters);
  logEvent('Drill', `→ ${drillId} with ${filters.length} carried filter(s): ${filters.map(f => `${f.columnName}=[${f.values.join(',')}]`).join('; ') || 'none'}`);
  const fallback = setTimeout(() => setOverlay('hidden'), 4000);
  authFailed = false;
  appliedRuntimeCols = new Set(); // fresh iframe carries no runtime filters yet (same as render())
  cfg._vizPointClick = false;     // a click inside the DETAIL board is not a new drill
  currentEmbed = doRender('liveboard', cfg, {
    onDone() { if (authFailed) return; clearTimeout(fallback); setOverlay('hidden'); },
    onError(msg) { clearTimeout(fallback); const str = typeof msg === 'string' ? msg : JSON.stringify(msg); if (str === '__NO_COOKIE__' || str === '__AUTH_FAILURE__') { authFailed = true; setOverlay('not-logged-in'); return; } showRenderError(str); },
    onEvent: logEvent,
  }, {
    // hiddenActionKeys() — not the raw list — so the derived/implied hides render() applies are
    // applied here too; the drill board would otherwise show actions the parent board hides.
    hiddenActions: hiddenActionKeys(getState()).map(k => Action[k]).filter(Boolean),
    disabledActions: getState().disabledActions.map(k => Action[k]).filter(Boolean),
    disabledActionReason: getState().disabledActionReason,
    customActions: [],
    runtimeParameters: getState().runtimeParameters,
    flags: { runtimeFilters: filters },
  });
  flowStart();
}

// Return from a drill: drop the back bar and re-render the parent board (filters restored by cfbBuild).
function exitDrill() {
  drillParent = null;
  delete window.__lastDrillFilters;   // never outlive the drill it described
  hideDrillBar();
  const cfb = $('#custom-filter-bar');
  if (cfb && getState().section === 'liveboard-custom') cfb.hidden = false;
  render();
}

function showDrillBar(drillId, filters) {
  let bar = $('#drill-bar');
  if (!bar) {
    bar = el('div', 'drill-bar'); bar.id = 'drill-bar';
    const stage = $('#stage'); const area = $('#embed-area');
    stage.insertBefore(bar, area);
  }
  // Carried date filters hold NUMERIC epochs (dtCarryFilter) — render them as ISO days, or the
  // bar reads "Order Date: 1769644800" and tells the viewer nothing.
  const summary = filters.length
    ? filters.map(f => `${f.columnName}: ${f.values.map(v => dtDisplayValue(f.columnName, v)).join(' / ')}`).join('  ·  ')
    : 'no filters carried';
  bar.innerHTML = '';
  const back = el('button', 'drill-back', '← Back');
  back.addEventListener('click', exitDrill);
  // textContent — drillId is a user-typed GUID and `summary` carries column names + values
  // pulled from the embed payload; neither may be parsed as HTML.
  const label = el('span', 'drill-label');
  const strong = el('strong'); strong.textContent = 'Drill-down';
  const filtersEl = el('span', 'drill-filters'); filtersEl.textContent = summary;
  label.append(strong, document.createTextNode(` · ${drillId} `), filtersEl);
  bar.append(back, label);
  bar.hidden = false;
}
function hideDrillBar() { const bar = $('#drill-bar'); if (bar) bar.remove(); }

// ═══ DRILL-THROUGH DEMO — summary Liveboard → event-grain detail rows ═════════
// Two host-side moves over one Liveboard, both driven from the Drill-through inspector panel:
//   1. POINT CLICK  → EmbedEvent.VizPointClick gives clickedPoint.selectedAttributes; those become
//      runtime filters, merged with whatever the user has set INSIDE the iframe (HostEvent.GetFilters)
//      and with the host's own filters, and carried into a detail Liveboard via the existing drill path.
//   2. "View detail" → a CONTEXTMENU/VIZ custom action scoped to ONE measure column
//      (dataModelIds.modelColumnNames) opens a host-rendered grid of event-grain rows fetched with
//      POST searchdata against a second, finer-grained model. The grid pages via record_offset and
//      reconciles the clicked measure against available_data_row_count.
// Nothing here is a security boundary: runtime filters are visible and editable in the URL, and the
// detail rows are only safe because searchdata runs under the VIEWER'S OWN token (RLS applies).

let dt = null;  // active detail view: { filters, kpi, columns, rows, reportedTotal, exhausted, offset, loading, error }

/** Build a TS search query string: the requested columns, then one equality clause per filter. */
/**
 * ThoughtSpot reports a bucketed attribute as "Day(Order Date)" / "Month(...)" etc., but the search
 * token is the underlying column. Strip the wrapper or the clause is rejected as a bad token.
 */
/** A filter value as the UI should SHOW it — date attributes arrive as raw epochs. */
function dtDisplayValue(col, v) {
  if (CFB_DATE_NAME_RE.test(col)) { const iso = cfbFmtDate(v); if (iso) return iso; }
  return String(v);
}

const DT_BUCKET_RE = /^(Day|Week|Month|Quarter|Year|Hour|Minute|Second)\((.+)\)$/i;

/** Split "Month(Order Date)" into its bucket and its underlying column. No wrapper → bucket ''. */
function dtBucket(name) {
  const m = DT_BUCKET_RE.exec(String(name).trim());
  return m ? { bucket: m[1].toLowerCase(), column: m[2] } : { bucket: '', column: String(name) };
}

function dtSearchColumn(name) {
  return dtBucket(name).column;
}

/**
 * Epoch SECONDS for an epoch-like value (seconds or milliseconds), else null.
 *
 * The magnitude window is a HEURISTIC for "is this integer a date at all", and it only covers
 * 1973-03-03 onwards — zero, negatives and any pre-1973 date fall outside it. Pass `known` when the
 * caller already PROVED the column is a date (ThoughtSpot wrapped it in a `Day(...)`/`Month(...)`
 * bucket): the heuristic is then unnecessary and actively harmful, because failing it carries the
 * value on as a string epoch that ThoughtSpot silently ignores. The millisecond window still
 * applies on that path — 1e11..1e14 SECONDS would be the year 5138 and later, so it is never the
 * intended reading.
 */
function dtEpochSec(v, known = false) {
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return null;
  if (n >= 1e11 && n < 1e14) return Math.floor(n / 1000);  // epoch milliseconds
  if (known) return n;                              // a bucket wrapper proves this is a date
  if (n >= 1e8 && n < 1e11) return n;               // epoch seconds (~1973–5138)
  return null;
}

/**
 * The INCLUSIVE last second of the bucket that starts at `startSec`, computed in UTC (the same
 * convention isoToEpochSec/isoToEndOfDayEpochSec use — local midnight offsets the value by the
 * browser's tz and the filter silently misses).
 */
function dtBucketEndSec(bucket, startSec) {
  const d = new Date(startSec * 1000);
  const y = d.getUTCFullYear(), mo = d.getUTCMonth(), da = d.getUTCDate();
  const h = d.getUTCHours(), mi = d.getUTCMinutes(), se = d.getUTCSeconds();
  let next;
  switch (bucket) {
    case 'week': next = Date.UTC(y, mo, da + 7); break;
    case 'month': next = Date.UTC(y, mo + 1, 1); break;
    case 'quarter': next = Date.UTC(y, mo - (mo % 3) + 3, 1); break;
    case 'year': next = Date.UTC(y + 1, 0, 1); break;
    // The sub-day buckets need their own arms: falling through to the day arm expands an Hour(...)
    // click to 24h (a Second(...) click to 86400x), which is exactly the over-wide detail set that
    // makes dtReconcile flag a mismatch that is not real.
    case 'hour': next = Date.UTC(y, mo, da, h + 1); break;
    case 'minute': next = Date.UTC(y, mo, da, h, mi + 1); break;
    case 'second': next = Date.UTC(y, mo, da, h, mi, se + 1); break;
    default: next = Date.UTC(y, mo, da + 1); break;   // day
  }
  return Math.floor(next / 1000) - 1;
}

/**
 * The buckets a MM/DD/YYYY search clause can express as a range. A sub-day bucket cannot: the
 * literal has day granularity, so an Hour(...) range would read as the whole day anyway. Those fall
 * back to the plain day-equality clause, which is the honest widest-true statement. (The RUNTIME
 * FILTER path is not limited this way — it carries epoch seconds, so it ranges over any bucket.)
 */
const DT_CLAUSE_RANGE_BUCKETS = new Set(['week', 'month', 'quarter', 'year']);

/**
 * MM/DD/YYYY (UTC) for epoch SECONDS — the one date literal ThoughtSpot's search parser accepts
 * here. Takes seconds rather than a raw value so the caller decides how the value was recognised;
 * routing through cfbFmtDate would re-impose its 1973+ magnitude window on an already-proven date.
 */
function dtMDY(sec) {
  const d = new Date(sec * 1000);
  if (isNaN(d.getTime())) return '';
  const p = x => String(x).padStart(2, '0');
  return `${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())}/${d.getUTCFullYear()}`;
}

/**
 * Turn a clicked attribute into a runtime filter fit to CARRY into another Liveboard.
 *   • the bucket wrapper is stripped — `Day(Order Date)` is a DISPLAY name, and a runtime filter
 *     on it matches no column, so the day scope is silently lost;
 *   • epoch values become NUMBERS (CLAUDE.md: date epochs sent as strings are ignored) in UTC;
 *   • a non-Day bucket becomes a BW_INC range covering the whole bucket, because the bucket's
 *     start alone would narrow a Month(...) click to the 1st of that month.
 * Non-date columns pass through unchanged as IN over their string values.
 */
function dtCarryFilter(columnName, values, operator) {
  const { bucket, column } = dtBucket(columnName);
  const raw = Array.isArray(values) ? values : [];
  const epochs = raw.map(v => dtEpochSec(v, !!bucket));
  const dateish = raw.length && epochs.every(e => e !== null)
    && (bucket || CFB_DATE_NAME_RE.test(column));
  if (!dateish) {
    return { columnName: column, operator: operator ?? RuntimeFilterOp.IN, values: raw.map(String) };
  }
  if (bucket && bucket !== 'day' && epochs.length) {
    // SEVERAL bucket starts (a Liveboard filter with two months selected) span one inclusive range
    // from the earliest start to the latest bucket end. BW_INC takes exactly two bounds and search
    // clauses are ANDed, so an OR of disjoint ranges is not expressible either way. A span is wider
    // than the selection when the months are not adjacent; collapsing to the bucket STARTS — the
    // old behaviour — scoped the detail board to the 1st of each month, which is simply wrong.
    const lo = Math.min(...epochs);
    const hi = Math.max(...epochs.map(e => dtBucketEndSec(bucket, e)));
    return { columnName: column, operator: RuntimeFilterOp.BW_INC, values: [lo, hi] };
  }
  return { columnName: column, operator: operator ?? RuntimeFilterOp.IN, values: epochs };
}

/**
 * A value as a search literal. Date attributes arrive as raw epochs and ThoughtSpot's search parser
 * wants **MM/DD/YYYY** here — `'2026-01-29'` and a bare 2026-01-29 are both rejected (verified live
 * on 26.8.0.cl). That format is locale-shaped, so a non-US cluster may want DD/MM/YYYY.
 */
function dtSearchLiteral(col, v, known = false) {
  if (known || CFB_DATE_NAME_RE.test(col)) {
    const sec = dtEpochSec(v, known);
    if (sec !== null) { const mdy = dtMDY(sec); if (mdy) return mdy; }
  }
  return String(v).replace(/'/g, '');
}

/** True when this filter set would emit at least one bucket RANGE clause. */
function dtUsesRangeClause(filters) {
  return (filters || []).some(f => DT_CLAUSE_RANGE_BUCKETS.has(dtBucket(f.columnName).bucket)
    && (f.values || []).some(v => dtEpochSec(v, true) !== null));
}

function dtQueryString(columns, filters, { noRange = false } = {}) {
  // "Order Date.daily" → "[Order Date].daily". Without a suffix ThoughtSpot picks its own bucketing
  // and will happily hand back Month(Order Date) when the rows you want are per-day.
  const cols = columns.map(c => {
    const m = /^(.*)\.([a-z_]+)$/.exec(c);
    return m ? `[${m[1]}].${m[2]}` : `[${c}]`;
  }).join(' ');
  // TS search literals are single-quoted, so a value containing a quote would break the query.
  // Drop those characters rather than risk a malformed clause — the caller logs what was sent.
  const clauses = filters.map(f => {
    const { bucket, column: col } = dtBucket(f.columnName);
    const raw = f.values || [];
    // Month/Quarter/Year/Week buckets cover a RANGE of days. Emitting only the bucket's start as a
    // single MM/DD/YYYY literal lists the 1st of the month while the KPI covers the whole month —
    // dtReconcile then flags a mismatch that is not real. Two space-joined clauses (TS search ANDs
    // them implicitly) in the same token syntax the Day clause uses; keyword forms are avoided
    // deliberately — `[Order Date].daily = '…'` silently returned the WRONG rows on 26.8.0.cl.
    const starts = DT_CLAUSE_RANGE_BUCKETS.has(bucket)
      ? raw.map(v => dtEpochSec(v, true)).filter(v => v !== null) : [];
    if (!noRange && starts.length) {
      const lo = dtMDY(Math.min(...starts));
      const hi = dtMDY(Math.max(...starts.map(e => dtBucketEndSec(bucket, e))));
      if (lo && hi) return `[${col}] >= '${lo}' [${col}] <= '${hi}'`;
    }
    const vals = raw.map(v => dtSearchLiteral(f.columnName, v, !!bucket)).filter(Boolean);
    if (!vals.length) return '';
    return vals.length === 1
      ? `[${col}] = '${vals[0]}'`
      : `[${col}] = ${vals.map(v => `'${v}'`).join(' ')}`;
  }).filter(Boolean);
  return [cols, ...clauses].join(' ').trim();
}

/** Resolve a per-row deep link. Accepts {Column} or {{Column}}; refuses anything not http(s). */
function dtResolveLink(tpl, rowObj) {
  if (!tpl) return '';
  const url = tpl.replace(/\{\{?\s*([^{}]+?)\s*\}?\}/g, (_, c) => encodeURIComponent(String(rowObj[c.trim()] ?? '')));
  return safeNavUrl(url); // same http(s)-only guard the URL custom actions use — no fourth copy
}

/** COMPACT data_rows are arrays aligned to column_names; give callers a name→value view. */
function dtRowObject(columns, row) {
  if (Array.isArray(row)) return Object.fromEntries(columns.map((c, i) => [c, row[i]]));
  return (row && typeof row === 'object') ? row : {};
}

/** The measure value the user actually clicked — the left half of the reconciliation badge. */
const dtIsNull = (v) => v === null || v === undefined || v === '' || v === '{Null}';

/**
 * The measure the record list is ABOUT.
 *
 * Prefer the configured `measureColumn` wherever it sits on the clicked point, because
 * `dataModelIds.modelColumnNames` scopes a custom action to a **visualization**, not to a column —
 * confirmed live: with the action scoped to 'Total Sales Amount', right-clicking the neighbouring
 * 'Total Sales Amount Quota' cell still shows it. There is no column-level scoping to fall back on
 * (verified: neither `dataModelIds` nor `metadataIds` accepts a "this cell only" scope), so a click
 * on an unsupported cell is expected and must be reported, not disguised. Returns `matched: true`
 * only when the CONFIGURED measure was actually on the clicked point; `matched: false` means the
 * label/value shown is a fallback the caller must flag as such, not the measure that was clicked.
 */
function dtClickedMeasure(payload) {
  const want = (getState().drill || {}).measureColumn;
  const pick = (m, matched) => ({ label: m.column?.name ?? m.columnName ?? 'KPI', value: m.value ?? m.dataValue, matched });
  const points = clickedPoints(payload);
  if (want) {
    for (const p of points) {
      const all = [...(p.selectedMeasures || []), ...(p.deselectedMeasures || [])];
      const m = all.find(x => (x?.column?.name ?? x?.columnName) === want && !dtIsNull(x.value ?? x.dataValue));
      if (m) return pick(m, true);
    }
  }
  // Fallback order: the clicked cell's own measure, then any other measure on the row. Skip nulls
  // throughout — a modal titled "<measure>: {Null}" tells the viewer nothing and reconciles against
  // nothing, so an adjacent real measure is strictly more useful than the empty cell they hit. Marked
  // matched:false so dtSummaryLine() can say plainly that this isn't the configured measure, instead
  // of quietly relabelling the modal as if it were.
  for (const p of points) {
    const m = (p.selectedMeasures || []).find(x => !dtIsNull(x.value ?? x.dataValue));
    if (m) return pick(m, false);
  }
  for (const p of points) {
    const m = (p.deselectedMeasures || []).find(x => !dtIsNull(x.value ?? x.dataValue));
    if (m) return pick(m, false);
  }
  return null;
}

// ── 1. Point click → filtered detail Liveboard ───────────────────────────────
window.__onVizPointClick = async (payload) => {
  const s = getState();
  const d = s.drill || {};
  if (s.section !== 'drillthrough' || !d.enabled) return;
  logEvent('VizPointClick', JSON.stringify(payload?.data ?? payload).slice(0, 300));
  // Trigger = 'click': a plain left-click on a cell/point opens the record list, the closest thing
  // to the hover-reveal "View details" affordance a native app can put inside its own table. We
  // cannot inject that link into the viz itself — it lives in a cross-origin iframe.
  if (d.trigger === 'click') {
    // Left-click is claimed by the record list, so a configured drill board would never fire.
    // Say so rather than leaving a set-but-dead setting.
    if (d.drillLiveboardId) logEvent('Drill', 'ℹ Opened-by is "left-click", so the point-click drill is off — the record list owns the click. Switch to right-click to use both.');
    await openDetailPanel(payload);
    return;
  }
  if (!d.drillLiveboardId) return;                       // panel-only setup: the action does the work
  if (drillParent) return;                               // already drilled — a click in the detail board is not a new drill
  // A Liveboard has many vizzes, and VizPointClick fires for all of them. Without this, clicking a
  // cell in the detail TABLE would drill away to the other board mid-demo. Scoping the drill to one
  // viz lets a chart drill AND a table open the record list on the same Liveboard.
  const clickedVizId = payload?.data?.vizId || payload?.vizId || '';
  if (d.drillVizId && clickedVizId && clickedVizId !== d.drillVizId) return;

  const raw = clickedAttributes(payload);
  if (!raw.length) {
    logEvent('Drill', '⚠ point click carried no dimensional attributes — nothing to filter by.');
    return;
  }
  // A carried filter is not the same object as a search token: strip the bucket wrapper and coerce
  // epochs to NUMBERS, or the detail board receives `Day(Order Date)=['1769644800']` — a string
  // epoch on a display-bucket name — and silently drops the whole day scope.
  const clicked = raw.map(f => dtCarryFilter(f.columnName, f.values, f.operator));
  // Also carry what the user set INSIDE the iframe. GetFilters returns a promise directly (no
  // callback arg); it is unsupported on some builds, so a failure degrades to host-side filters only.
  const mine = currentEmbed;   // the embed this click came from — see the staleness check below
  let fromEmbed = [];
  try {
    const res = await mine?.trigger(HostEvent.GetFilters);
    const list = Array.isArray(res) ? res : (res?.filters || res?.data || []);
    fromEmbed = (Array.isArray(list) ? list : [])
      .filter(f => f?.column && Array.isArray(f.values) && f.values.length)
      .map(f => dtCarryFilter(f.column, f.values, RuntimeFilterOp[f.operator]));
    logEvent('HostEvent', `GetFilters → ${fromEmbed.length} Liveboard filter(s) carried`);
  } catch (e) {
    logEvent('HostEvent', `GetFilters unavailable (${e.message}) — carrying host-side filters only`);
  }
  // The await above is a suspension point: the user may have switched section, already drilled, or
  // caused a re-render in the meantime. Re-check every precondition against the CURRENT state
  // before navigating, or a stale click drills the board that replaced it.
  if (currentEmbed !== mine || getState().section !== 'drillthrough' || drillParent) {
    logEvent('Drill', 'ℹ point click went stale while awaiting GetFilters — not drilling.');
    return;
  }
  // Clicked attributes win: they are the point the user actually selected. De-dupe by column so a
  // board filter on the same column can't AND itself against the click into an empty result.
  const byCol = new Map();
  [...buildParentRuntimeFilters(), ...fromEmbed, ...clicked].forEach(f => byCol.set(f.columnName, f));
  enterDrill(d.drillLiveboardId, [...byCol.values()]);
};

// ── 2. "View detail" → host-rendered, paged grid of event-grain rows ─────────
async function openDetailPanel(payload) {
  const s = getState();
  const d = s.drill || {};
  if (!d.detailModelId) { toast('Drill-through: pick a detail Model first.'); return; }
  if (!d.detailColumns?.length) { toast('Drill-through: list the detail columns to show first.'); return; }

  // Scope the detail query to the clicked point. Prefer the configured scope column when the click
  // carries it; otherwise fall back to every dimensional attribute on the point.
  const attrs = clickedAttributes(payload);
  // Compare the UNDERLYING columns: the click reports `Day(Order Date)` while a user configuring
  // the scope naturally types `Order Date`, and a raw string compare would never match.
  const wantScope = dtSearchColumn(d.scopeColumn || '');
  const scoped = d.scopeColumn ? attrs.filter(f => dtSearchColumn(f.columnName) === wantScope) : attrs;
  const filters = scoped.length ? scoped : attrs;
  // The action shows on every cell of the viz (no per-cell scoping exists), so refuse a click whose
  // CELL isn't the configured measure. `selected*` is the clicked cell, `deselected*` the rest of the
  // row (verified live) — so a right-click on "Employee Name" has the measure only in deselected.
  // Opt-in (Drill-through → "Only drill from one column"). The name is what the chart SHOWS, which can
  // differ from the model column in measureColumn, so match case-insensitively on the clicked cell.
  const only = d.onlyColumn ? String(d.onlyColumnName || '').trim().toLowerCase() : '';
  if (only) {
    const cols = clickedPoints(payload).flatMap(p => [...(p.selectedMeasures || []), ...(p.selectedAttributes || [])]);
    const nm = c => String(c?.column?.name ?? c?.columnName ?? '');
    const cell = cols.find(c => nm(c).trim().toLowerCase() === only);
    if (!cell || dtIsNull(cell.value ?? cell.dataValue)) {
      const clicked = cols[0] ? nm(cols[0]) : '';
      toast(`${clicked ? `You clicked "${clicked}". ` : ''}Drill-down is limited to "${d.onlyColumnName.trim()}" — change it under Drill-through → Only drill from one column.`);
      logEvent('Drill', `ℹ clicked cell is not "${d.onlyColumnName.trim()}" — drill refused`);
      return;
    }
  }
  const kpi = dtClickedMeasure(payload);
  if (d.measureColumn && (!kpi || kpi.matched === false)) {
    logEvent('Drill', kpi
      ? `⚠ configured measure "${d.measureColumn}" not on this selection — showing "${kpi.label}" instead (see the panel banner)`
      : `⚠ configured measure "${d.measureColumn}" not on this selection — no measure on the clicked row`);
  }
  const dropped = dtDroppedAttrs.slice();

  dt = { filters, kpi, dropped, columns: [], rows: [], reportedTotal: 0, exhausted: false, offset: 0, loading: true, error: '' };
  renderDetail();
  await dtFetchPage(true);
}

/** Fetch one page and merge it into `dt`. `reset` replaces the rows, otherwise it appends. */
async function dtFetchPage(reset = false) {
  const s = getState();
  const d = s.drill || {};
  if (!dt) return;
  const mine = dt;   // the view this fetch belongs to; openDetailPanel REPLACES `dt` on every click
  mine.loading = true; mine.error = '';
  renderDetail();
  const query = dtQueryString(d.detailColumns, mine.filters, { noRange: mine.rangeDowngraded });
  const offset = reset ? 0 : mine.offset;
  logEvent('Drill-through', `searchdata ← "${query}" (offset ${offset}, size ${d.pageSize})`);
  let res = await Discovery.searchDataPage(s.host, {
    queryString: query, modelId: d.detailModelId, offset, size: d.pageSize,
  });
  if (!dt || dt !== mine) return;
  // The bucket RANGE clause is EXTRAPOLATED syntax: only the single-day form
  // `[Order Date] = 'MM/DD/YYYY'` has been confirmed on a live cluster, and this parser's failure
  // mode is not an error — `[Order Date].daily = '…'` returned HTTP 200 with the WRONG rows. An
  // empty first page is the cheapest signal that the range was not understood, so retry ONCE with
  // the day clause and say so, rather than presenting "no detail rows" as the answer.
  if (reset && res.ok && !res.rows.length && !mine.rangeDowngraded && dtUsesRangeClause(mine.filters)) {
    mine.rangeDowngraded = true;
    const fallback = dtQueryString(d.detailColumns, mine.filters, { noRange: true });
    logEvent('Drill-through', `⚠ the bucket range clause returned 0 rows — this cluster may not accept it. Retrying once with the bucket-start day clause: "${fallback}"`);
    res = await Discovery.searchDataPage(s.host, {
      queryString: fallback, modelId: d.detailModelId, offset: 0, size: d.pageSize,
    });
  }
  // Closed, or superseded by a later click, while the fetch was in flight. Writing into a view that
  // is no longer `dt` would append one click's page 2 onto another click's rows (last write wins).
  if (!dt || dt !== mine) return;
  dt.loading = false;
  if (!res.ok) {
    dt.error = res.error || 'searchdata failed';
    logEvent('Drill-through', `✗ ${dt.error}`);
  } else {
    dt.columns = res.columns;
    dt.rows = reset ? res.rows : [...dt.rows, ...res.rows];
    dt.offset = dt.rows.length;
    // Do NOT trust available_data_row_count as the total. The REST schema documents it as "Total
    // available data row count", but on 26.8.0.cl it comes back equal to returned_data_row_count on
    // every page — including a full 1,000-row one — so a full page tells you nothing about the total.
    // The only reliable end-of-data signal is a SHORT page. `reportedTotal` is kept and used only
    // when it actually exceeds what we've loaded, so a cluster that DOES report a real total still
    // gets the nicer "N of M" display.
    dt.reportedTotal = Number.isFinite(res.totalRows) ? res.totalRows : 0;
    dt.exhausted = res.rows.length < d.pageSize;
    const known = dtKnownTotal();
    logEvent('Drill-through', `✓ ${res.rows.length} row(s) · ${dt.rows.length} loaded${known === null ? ' (more available)' : ` of ${known}`}`);
  }
  renderDetail();
}

/**
 * The true row count, or null when it is genuinely unknown.
 *   • a cluster that reports a real total (> what we hold) → trust it
 *   • we paged until a short page came back → we hold everything
 *   • otherwise a full page came back and the total is unknowable without fetching more
 * Returning null is the honest answer, and it is what stops the badge claiming a false mismatch.
 */
function dtKnownTotal() {
  if (!dt) return null;
  if (dt.reportedTotal > dt.rows.length) return dt.reportedTotal;
  if (dt.exhausted) return dt.rows.length;
  return null;
}

let dtKeyHandler = null;   // Esc-to-close, bound only while the modal is mounted

const dtNum = (n) => n.toLocaleString(undefined, { maximumFractionDigits: 4 });

/**
 * Reconcile the clicked measure against the detail rows. WHICH comparison is right depends on the
 * measure: a count ("57 Conversations") reconciles against the ROW COUNT, but a sum ("Total Sales
 * Amount: 185,915.1558") never will — it reconciles against the SUM of the matching detail column.
 * Pick automatically: if a detail column carries the same name as the clicked measure, add it up;
 * otherwise count rows. Either way, only claim a mismatch once paging is finished.
 */
function dtReconcile() {
  const noun = (getState().drill || {}).recordNoun || 'rows';
  const kpiNum = dt.kpi ? Number(dt.kpi.value) : NaN;
  const head = dt.kpi ? `${dt.kpi.label}: ${Number.isFinite(kpiNum) ? dtNum(kpiNum) : dt.kpi.value} · ` : '';
  const settled = dt.exhausted && !dt.loading && !dt.error;
  const measureCol = dt.kpi ? dt.columns.find(c => c === dt.kpi.label) : null;

  if (measureCol && Number.isFinite(kpiNum)) {
    const sum = dt.rows.reduce((a, row) => {
      const n = Number(dtRowObject(dt.columns, row)[measureCol]);
      return a + (Number.isFinite(n) ? n : 0);
    }, 0);
    const tol = Math.max(0.01, Math.abs(kpiNum) * 1e-9); // floats via two aggregations
    const mismatch = settled && Math.abs(sum - kpiNum) > tol;
    return {
      text: `${head}${dt.rows.length}${dt.exhausted ? '' : '+'} ${noun} · \u03a3 ${dtNum(sum)}${dt.exhausted ? '' : '\u2026'}`,
      mismatch,
      reconciled: settled && !mismatch,
      tip: !settled ? 'Load more to finish reconciling — this is the sum of the rows loaded so far.'
        : mismatch ? 'The clicked measure and the sum of the detail rows disagree — the two are not measuring the same thing.'
        : 'The detail rows add up to exactly the measure you clicked.',
    };
  }

  const known = dtKnownTotal();
  const rowsTxt = dt.loading && !dt.rows.length ? '\u2026' : (known === null ? `${dt.rows.length}+ ${noun}` : `${known} ${noun}`);
  const mismatch = Number.isFinite(kpiNum) && !dt.loading && !dt.error && known !== null && kpiNum !== known;
  return {
    text: `${head}${rowsTxt}`,
    mismatch,
    // A tick only when a real comparison happened: a numeric measure, paging settled, and it matched.
    reconciled: Number.isFinite(kpiNum) && known !== null && !dt.loading && !dt.error && !mismatch,
    tip: mismatch ? 'The clicked measure and the detail row count disagree — the two models are not counting the same grain.'
      : known === null && !dt.loading ? 'A full page came back, so the total is not known yet — load more to reconcile.' : '',
  };
}

function dtClosePanel() {
  dt = null;
  document.getElementById('dt-panel')?.remove();
  document.getElementById('dt-modal')?.remove();
  if (dtKeyHandler) { document.removeEventListener('keydown', dtKeyHandler); dtKeyHandler = null; }
}

/** Paint whichever surface the setup asks for. Both read the same `dt` state. */
function renderDetail() {
  const pres = (getState().drill || {}).presentation;
  if (pres === 'panel') { document.getElementById('dt-modal')?.remove(); renderDetailPanel(); return; }
  document.getElementById('dt-panel')?.remove();
  renderDetailModal();
}

/**
 * One cell, ready to display. COMPACT search results carry date columns as RAW EPOCH NUMBERS with no
 * type metadata (the same constraint the custom filter bar hit), so `Month(Order Date)` arrives as
 * 1733011200 and would render as a meaningless integer. Reuse the filter bar's name heuristic +
 * epoch formatter rather than inventing a second one.
 */
function dtCell(rowObj, col) {
  const v = rowObj[col];
  if (v === null || v === undefined || v === '') return '';
  if (CFB_DATE_NAME_RE.test(col)) { const iso = cfbFmtDate(v); if (iso) return iso; }
  return String(v);
}

/** title = first column · date-ish column to the right · everything else in the meta line. */
function dtSplitColumns(cols) {
  const title = cols[0];
  const dateCol = cols.slice(1).find(c => CFB_DATE_NAME_RE.test(c)) || '';
  return { title, dateCol, meta: cols.filter(c => c !== title && c !== dateCol) };
}

/** "12 orders · Total Sales Amount: 4,291 — Jordan Example · Europe" */
function dtSummaryLine() {
  const r = dtReconcile();
  const scope = dt.filters.map(f => `${f.columnName}: ${f.values.map(dtDisplayValue.bind(null, f.columnName)).join(' / ')}`).join(' · ');
  // An attribute the clicked row carried as {Null} cannot become a filter, so the detail query is
  // WIDER than the cell the user clicked. Say which ones rather than dropping them silently.
  const skipped = (dt.dropped || []).length ? ` · not scoped ({Null}): ${dt.dropped.join(', ')}` : '';
  // The action can't be scoped to one column (no such SDK option — see dtClickedMeasure), so a click
  // on an unsupported cell is expected. Say so instead of quietly relabelling the modal after
  // whichever measure happened to be on the row — that reads as a bug, not a boundary. Only warn
  // when a measure was actually configured; a plain attribute click (no measureColumn set) legitimately
  // carries no measure and is not an error.
  const wantMeasure = (getState().drill || {}).measureColumn;
  const unsupported = dt.kpi && dt.kpi.matched === false
    ? ` · ⚠ configured measure "${wantMeasure}" not on this selection — showing "${dt.kpi.label}" instead`
    : (wantMeasure && !dt.kpi ? ` · ⚠ configured measure "${wantMeasure}" not on this selection` : '');
  return `${r.text}${scope ? ` — ${scope}` : ''}${skipped}${unsupported}`;
}

/** One record row: icon · title + meta · date · chevron. The whole row is the link when one resolves. */
function dtRecordEl(rowObj, cols, d) {
  const { title, dateCol, meta } = dtSplitColumns(cols);
  const cell = (c) => dtCell(rowObj, c);
  const href = dtResolveLink(d.linkTemplate, rowObj);
  const row = el(href ? 'a' : 'div', `dt-rec${href ? '' : ' dt-rec--flat'}`);
  if (href) { row.href = href; row.target = '_blank'; row.rel = 'noopener noreferrer'; }
  else if (d.linkTemplate) row.title = 'Blocked: the link template did not resolve to a plain http(s) URL.';

  const icon = el('span', 'dt-rec-icon'); icon.setAttribute('aria-hidden', 'true');
  const main = el('div', 'dt-rec-main');
  const t = el('div', 'dt-rec-title'); t.textContent = cell(title) || '—';
  const m = el('div', 'dt-rec-meta'); m.textContent = meta.map(cell).filter(Boolean).join(' • ');
  main.append(t, m);
  const right = el('div', 'dt-rec-right');
  if (dateCol) { const dd = el('div', 'dt-rec-date'); dd.textContent = cell(dateCol); right.appendChild(dd); }
  const chev = el('span', 'dt-rec-chev'); chev.textContent = '›';
  row.append(icon, main, right, chev);
  return row;
}

/** Shimmer placeholders, so the modal has shape before the first page lands. */
function dtSkeletonEl(n = 6) {
  const wrap = el('div', 'dt-skel');
  for (let i = 0; i < n; i++) {
    const r = el('div', 'dt-skel-row');
    r.append(el('span', 'dt-skel-dot'), el('span', 'dt-skel-line'), el('span', 'dt-skel-line dt-skel-line--short'));
    wrap.appendChild(r);
  }
  return wrap;
}

// Centred record list over the board — the shape of the drill-through pattern customers recognise:
// title = the measure you clicked, a period subtitle, a one-line summary, then the individual
// records behind that number, each one clickable through to the system that owns it.
function renderDetailModal() {
  const s = getState();
  const d = s.drill || {};
  let modal = document.getElementById('dt-modal');
  if (!dt) { modal?.remove(); return; }
  if (!modal) {
    modal = el('div', 'modal'); modal.id = 'dt-modal';
    const scrim = el('div', 'modal-scrim');
    scrim.addEventListener('click', dtClosePanel);
    const panel = el('div', 'modal-panel modal-panel--center dt-modal-panel'); panel.id = 'dt-modal-panel';
    modal.append(scrim, panel);
    document.body.appendChild(modal);
    // Toggling panel ↔ modal re-mounts the modal, so remove any previous binding before adding —
    // otherwise each toggle leaves another live Esc listener behind.
    if (dtKeyHandler) document.removeEventListener('keydown', dtKeyHandler);
    dtKeyHandler = (ev) => { if (ev.key === 'Escape') dtClosePanel(); };
    document.addEventListener('keydown', dtKeyHandler);
  }
  const panel = document.getElementById('dt-modal-panel');
  panel.innerHTML = '';

  const head = el('div', 'modal-head');
  const heading = el('div');
  const title = el('div', 'modal-title');
  title.textContent = dt.kpi?.label || d.actionLabel || 'Detail';
  heading.appendChild(title);
  if (d.periodLabel) { const sub = el('div', 'modal-sub'); sub.textContent = d.periodLabel; heading.appendChild(sub); }
  const x = el('button', 'modal-close'); x.type = 'button'; x.textContent = '✕';
  x.setAttribute('aria-label', 'Close'); x.addEventListener('click', dtClosePanel);
  head.append(heading, x);
  panel.appendChild(head);

  const body = el('div', 'modal-body dt-modal-body');
  const rec = dtReconcile();
  const summary = el('div', `dt-summary${rec.mismatch ? ' dt-summary--mismatch' : ''}`);
  summary.textContent = dtSummaryLine() + (rec.mismatch ? '  ⚠' : (rec.reconciled ? '  ✓' : ''));
  if (rec.tip) summary.title = rec.tip;
  body.appendChild(summary);

  if (dt.error) { const e = el('div', 'dt-error'); e.textContent = dt.error; body.appendChild(e); }

  if (dt.loading && !dt.rows.length) {
    body.appendChild(dtSkeletonEl());
  } else if (dt.rows.length) {
    const list = el('div', 'dt-reclist');
    dt.rows.forEach(r => list.appendChild(dtRecordEl(dtRowObject(dt.columns, r), dt.columns, d)));
    body.appendChild(list);
  } else if (!dt.error) {
    const empty = el('div', 'dt-empty'); empty.textContent = 'No detail rows behind this value.';
    body.appendChild(empty);
  }
  panel.appendChild(body);

  const foot = el('div', 'modal-foot dt-modal-foot');
  const known = dtKnownTotal();
  const count = el('span', 'dt-count');
  count.textContent = dt.loading && !dt.rows.length ? 'Loading…'
    : (known === null ? `Showing ${dt.rows.length} — more available` : `Showing ${dt.rows.length} of ${known}`);
  foot.appendChild(count);
  if (!dt.exhausted && !dt.error) {
    const more = el('button', 'dt-more'); more.type = 'button';
    more.textContent = dt.loading ? 'Loading…' : `Load more (${d.pageSize})`;
    more.disabled = dt.loading;
    more.addEventListener('click', () => { dtFetchPage(false); });
    foot.appendChild(more);
  }
  const viewAll = safeNavUrl(d.viewAllUrl || '');
  if (viewAll) {
    const a = el('a', 'dt-viewall'); a.href = viewAll; a.target = '_blank'; a.rel = 'noopener noreferrer';
    a.textContent = `View all ${d.recordNoun || 'records'}`;
    foot.appendChild(a);
  }
  panel.appendChild(foot);
}

function renderDetailPanel() {
  const s = getState();
  const d = s.drill || {};
  let panel = document.getElementById('dt-panel');
  if (!dt) { panel?.remove(); return; }
  if (!panel) {
    panel = el('div', 'dt-panel'); panel.id = 'dt-panel';
    const stage = $('#stage'); const bottom = $('#bottom');
    if (bottom) stage.insertBefore(panel, bottom); else stage.appendChild(panel);
  }
  panel.innerHTML = '';

  // ── header: what was clicked, the reconciliation badge, and a close button ──
  const head = el('div', 'dt-head');
  const title = el('div', 'dt-title');
  const strong = el('strong'); strong.textContent = d.actionLabel || 'View detail';
  const scope = el('span', 'dt-scope');
  scope.textContent = (dt.filters.length
    ? dt.filters.map(f => `${f.columnName}: ${f.values.map(dtDisplayValue.bind(null, f.columnName)).join(' / ')}`).join('  ·  ')
    : 'no scope carried from the click')
    + ((dt.dropped || []).length ? `  ·  not scoped ({Null}): ${dt.dropped.join(', ')}` : '');
  title.append(strong, document.createTextNode(' · '), scope);

  // The point of the badge: the KPI the user clicked and the number of detail rows behind it should
  // agree. When they don't, the summary and the detail model are not counting the same thing —
  // which is exactly the question a customer asks, so make the mismatch loud rather than hiding it.
  const badge = el('div', 'dt-badge');
  const r = dtReconcile();
  if (r.mismatch) badge.classList.add('dt-badge--mismatch');
  badge.textContent = r.text + (r.mismatch ? ' ⚠' : '');
  if (r.tip) badge.title = r.tip;

  const close = el('button', 'dt-close'); close.type = 'button';
  close.textContent = '✕'; close.setAttribute('aria-label', 'Close detail panel');
  close.addEventListener('click', dtClosePanel);
  head.append(title, badge, close);
  panel.appendChild(head);

  if (dt.error) {
    const err = el('div', 'dt-error'); err.textContent = dt.error;   // upstream text — never innerHTML
    panel.appendChild(err);
  }

  // ── the rows ──
  if (dt.columns.length) {
    const wrap = el('div', 'dt-table-wrap');
    const table = el('table', 'dt-table');
    const thead = el('thead'); const htr = el('tr');
    dt.columns.forEach(name => { const th = el('th'); th.textContent = name; htr.appendChild(th); });
    if (d.linkTemplate) htr.appendChild(el('th'));        // link column has no header label
    thead.appendChild(htr); table.appendChild(thead);
    const tbody = el('tbody');
    dt.rows.forEach(row => {
      const rowObj = dtRowObject(dt.columns, row);
      const tr = el('tr');
      dt.columns.forEach(name => {
        const td = el('td');
        td.textContent = dtCell(rowObj, name) || '—';
        tr.appendChild(td);
      });
      if (d.linkTemplate) {
        const td = el('td', 'dt-linkcell');
        const href = dtResolveLink(d.linkTemplate, rowObj);
        if (href) {
          const a = el('a', 'dt-link'); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
          a.textContent = 'Open ↗';
          td.appendChild(a);
        } else {
          const bad = el('span', 'dt-link-bad'); bad.textContent = '—';
          bad.title = 'Blocked: the link template did not resolve to a plain http(s) URL.';
          td.appendChild(bad);
        }
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    });
    table.appendChild(tbody); wrap.appendChild(table);
    panel.appendChild(wrap);
  }

  // ── footer: how far we've paged, and the Load-more control ──
  const foot = el('div', 'dt-foot');
  const knownFoot = dtKnownTotal();
  const count = el('span', 'dt-count');
  count.textContent = dt.loading && !dt.rows.length
    ? 'Loading…'
    : (knownFoot === null
      ? `Showing ${dt.rows.length} rows — more available`
      : `Showing ${dt.rows.length} of ${knownFoot} row${knownFoot === 1 ? '' : 's'}`);
  foot.appendChild(count);
  // A SHORT page is the end-of-data signal, not a row-count comparison (see dtFetchPage).
  if (!dt.exhausted && !dt.error) {
    const more = el('button', 'dt-more'); more.type = 'button';
    more.textContent = dt.loading ? 'Loading…' : `Load more (${d.pageSize})`;
    more.disabled = dt.loading;
    // record_offset paging is what gets you past the 1,000-row response cap on searchdata.
    more.addEventListener('click', () => { dtFetchPage(false); });
    foot.appendChild(more);
  }
  panel.appendChild(foot);
}

// ── Drill-through presets ────────────────────────────────────────────────────
// A whole drill-through setup is ten-odd fields, and re-entering them (or hunting for an old
// share link) every time is the main friction in demoing this. Presets live in localStorage, per
// browser: they are a convenience, not shareable state, so they deliberately do NOT go through
// state.js or the #s= hash. The share link remains the way to hand a setup to someone else.
const DRILL_PRESETS_KEY = 'tsp_drill_presets_v1';
let dpreNaming = false;      // the Save control is showing its name input
let dpreArmed = '';          // preset name whose ✕ is armed for a second, confirming click

function drillPresets() {
  try {
    const raw = localStorage.getItem(DRILL_PRESETS_KEY);
    const obj = raw ? JSON.parse(raw) : null;
    return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
  } catch (_) { return {}; }
}
function writeDrillPresets(all) {
  try { localStorage.setItem(DRILL_PRESETS_KEY, JSON.stringify(all)); } catch (_) { /* private mode */ }
}

/**
 * Apply a saved preset. The patch is built by walking the CURRENT drill slice's own keys, so a
 * hand-edited or corrupted localStorage entry can only ever set keys the app already has — no
 * prototype-polluting key can make it through, and no unknown field is introduced.
 */
function applyDrillPreset(name) {
  const p = drillPresets()[name];
  if (!p) return;
  const cur = getState().drill || {};
  const patch = {};
  for (const k of Object.keys(cur)) {
    if (Object.prototype.hasOwnProperty.call(p.drill || {}, k)) patch[k] = p.drill[k];
  }
  const next = { drill: { ...cur, ...patch } };
  if (p.liveboardId) next.liveboardId = String(p.liveboardId).slice(0, 128);
  setState(next);
  logEvent('Drill-through', `preset applied: ${name}`);
  renderInspector();
  render();
}

/** Collapsible sub-group inside an accordion, so the panel opens on the few fields that matter. */
function subGroup(title, openByDefault = false) {
  const wrap = el('details', 'insp-sub');
  if (openByDefault) wrap.open = true;
  const sum = el('summary', 'insp-sub-sum');
  sum.textContent = title;                       // static, developer-authored
  const body = el('div', 'insp-sub-body');
  wrap.append(sum, body);
  return { el: wrap, body };
}

/** The preset row: saved setups as chips, plus a control to name and store the current one. */
function drillPresetBar(s) {
  const all = drillPresets();
  const names = Object.keys(all).sort((a, b) => a.localeCompare(b));
  const bar = el('div', 'dpre');

  names.forEach(name => {
    const chip = el('span', 'dpre-chip');
    const go = el('button', 'dpre-go'); go.type = 'button';
    go.textContent = name;                       // user-typed — textContent, never innerHTML
    go.title = 'Apply this setup';
    go.addEventListener('click', () => { dpreArmed = ''; applyDrillPreset(name); });
    const x = el('button', `dpre-x${dpreArmed === name ? ' dpre-x--armed' : ''}`); x.type = 'button';
    x.textContent = dpreArmed === name ? 'Delete?' : '\u2715';
    x.setAttribute('aria-label', `Delete preset ${name}`);
    x.addEventListener('click', () => {
      if (dpreArmed !== name) { dpreArmed = name; renderInspector(); return; }
      const next = drillPresets(); delete next[name]; writeDrillPresets(next);
      dpreArmed = ''; renderInspector();
    });
    chip.append(go, x);
    bar.appendChild(chip);
  });

  if (dpreNaming) {
    const inp = el('input', 'inp dpre-input'); inp.type = 'text';
    inp.placeholder = 'Name this setup'; inp.maxLength = 60;
    const commit = () => {
      const name = inp.value.trim();
      if (!name) { dpreNaming = false; renderInspector(); return; }
      const cur = getState();
      writeDrillPresets({ ...drillPresets(), [name]: { liveboardId: cur.liveboardId, drill: { ...cur.drill } } });
      dpreNaming = false; renderInspector();
    };
    inp.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') commit();
      if (ev.key === 'Escape') { dpreNaming = false; renderInspector(); }
    });
    const ok = el('button', 'dpre-add dpre-add--cta'); ok.type = 'button'; ok.textContent = 'Save';
    ok.addEventListener('click', commit);
    bar.append(inp, ok);
    setTimeout(() => inp.focus(), 0);
  } else {
    const add = el('button', `dpre-add${names.length ? '' : ' dpre-add--cta'}`); add.type = 'button';
    add.textContent = names.length ? '\uFF0B Save current' : '\uFF0B Save this setup as a preset';
    add.title = 'Store these settings in this browser so you can reapply them in one click';
    add.addEventListener('click', () => { dpreNaming = true; dpreArmed = ''; renderInspector(); });
    bar.appendChild(add);
  }
  return bar;
}

// — Drill-through setup panel (inspector) —
function sectionDrillthrough(s) {
  const d = s.drill || {};
  const set = (patch) => { setState({ drill: { ...getState().drill, ...patch } }); };
  const c = el('div', 'sec-body');

  c.appendChild(infoHint(
    'Summary Liveboard \u2192 detail rows, entirely host-side.',
    'Pick the Liveboard above as your summary board. A right-click action scoped to the summary '
    + 'Model\u2019s measure column opens a paged list of event-grain rows fetched with POST searchdata '
    + 'against a finer-grained Model. Separately, a point click can carry that point\u2019s attributes '
    + '(plus any filters set inside the iframe, via HostEvent.GetFilters) into a second Liveboard. '
    + 'Works the same on a KPI/single-value visualization: a click reports that number in '
    + 'selectedMeasures with no dimensional attributes, so the record list opens unscoped by dimension '
    + '(just whatever Liveboard filters are already active) \u2014 which is correct, since a KPI number '
    + 'is a total, not one row of a chart. '
    + 'Needs SDK 1.43.0+ / cluster 10.14.0.cl+ for the column scoping. '
    + 'There is no column- or cell-level scoping for the action itself: it shows on every cell of a '
    + 'visualization built on that column (or every pinned visualization\u2019s cells), so a click on the '
    + 'wrong cell is expected and is reported in the panel rather than hidden \u2014 see the \u26a0 note in '
    + 'the record list when it happens.'));

  c.appendChild(drillPresetBar(s));
  c.appendChild(el('div', 'fld-hint', 'Presets are stored in this browser only. To hand a setup to someone else, share the page URL instead.'));

  c.appendChild(toggleField('Enable drill-through', d.enabled, v => { set({ enabled: v }); renderInspector(); render(); },
    'Injects the column-scoped action and listens for point clicks on this section only.'));

  const wsOpts = (discovered.worksheets || []).map(w => ({ id: w.id, name: w.name }));
  const lbOpts = (discovered.liveboards || []).map(l => ({ id: l.id, name: l.name }));

  // ── the five fields a working setup actually needs ──
  c.appendChild(labeledSelect('Summary Model', d.summaryModelId, wsOpts, v => { set({ summaryModelId: v }); renderInspector(); render(); },
    'The Model behind the summary Liveboard.', !connected, true));
  c.appendChild(textField('Measure column', d.measureColumn, v => { set({ measureColumn: v }); render(); },
    'e.g. Meeting count'));
  c.appendChild(el('div', 'fld-hint', 'Together these scope the action as &quot;&lt;modelGuid&gt;::&lt;column&gt;&quot;. Leave either blank and no action is injected.'));
  c.appendChild(toggleField('Only drill from one column', d.onlyColumn, v => { set({ onlyColumn: v }); renderInspector(); },
    'Off = any cell of a viz that shows the action drills. On = only clicks on the column you name.'));
  if (d.onlyColumn) {
    c.appendChild(textField('Drill column', d.onlyColumnName, v => set({ onlyColumnName: v }), d.measureColumn || 'Total sales'));
    c.appendChild(el('div', 'fld-hint', 'Use the name as it appears on the chart (axis or header label), which can differ from the model column name. Matching ignores case.'));
  }

  // Column scoping alone puts the action on every viz built on that column. Naming visualizations
  // here adds metadataIds.vizIds, which is the only way to keep it off the rest of the board.
  const pinned = d.actionVizIds || [];
  // connected-gated, matching the S10 fence on the 'viz' picker above: an unfenced call here would
  // fire this CREDENTIALED POST before a shared-link host is confirmed. Because loadViz() only ever
  // fetches once per liveboardId, firing it too early (or while briefly disconnected) permanently
  // poisons the cache to null and leaves this picker disabled forever with no visible reason \u2014
  // hence the explicit failure note + Retry below, rather than a silently-stuck dropdown.
  if (connected && s.liveboardId && vizCache[s.liveboardId] === undefined && !_vizLoading.has(s.liveboardId)) {
    loadViz(s.liveboardId).then(() => renderInspector());
  }
  const allViz = vizCache[s.liveboardId] || [];
  const pickable = allViz.filter(v => !pinned.includes(v.id));
  const vizFailed = s.liveboardId && (vizCache[s.liveboardId] === null || vizCache[s.liveboardId]?.length === 0);
  c.appendChild(labeledSelect('Show the action only on', '', pickable,
    v => { if (v) set({ actionVizIds: [...pinned, v] }); renderInspector(); render(); },
    _vizLoading.has(s.liveboardId) ? 'Loading\u2026' : vizFailed ? 'Visualization list failed to load' : (pinned.length ? '' : 'Every visualization built on that column'),
    !connected || !pickable.length));
  if (vizFailed) {
    const note = el('div', 'sec-note sec-note--warn');
    note.textContent = vizCache[s.liveboardId] === null
      ? 'Could not list this Liveboard\u2019s visualizations (permissions, or the connection dropped mid-request). '
      : 'No visualizations came back for this Liveboard. ';
    const retry = el('button', 'dpre-go'); retry.type = 'button'; retry.textContent = 'Retry';
    retry.addEventListener('click', () => retryLoadViz(s.liveboardId));
    note.appendChild(retry);
    c.appendChild(note);
  }
  if (pinned.length) {
    const chips = el('div', 'dpre');
    pinned.forEach(id => {
      const nm = (allViz.find(v => v.id === id) || {}).name || id;
      const chip = el('span', 'dpre-chip');
      const lbl = el('button', 'dpre-go'); lbl.type = 'button'; lbl.disabled = true;
      lbl.textContent = nm;                      // viz names come from TS — textContent only
      lbl.title = id;
      const x = el('button', 'dpre-x'); x.type = 'button'; x.textContent = '\u2715';
      x.setAttribute('aria-label', `Stop showing the action on ${nm}`);
      x.addEventListener('click', () => { set({ actionVizIds: pinned.filter(p => p !== id) }); renderInspector(); render(); });
      chip.append(lbl, x);
      chips.appendChild(chip);
    });
    c.appendChild(chips);
  }
  c.appendChild(el('div', 'fld-hint', 'Leave empty and the action appears on every visualization built on the measure column, which on a busy Liveboard is most of the board.'));

  c.appendChild(toggleField('Hide "Show underlying data" too', d.hideUnderlyingData, v => { set({ hideUnderlyingData: v }); render(); },
    'Removes "Show underlying data" from exactly the right-click menus that show your action, via a CSS rule (rules_UNSTABLE). Every other visualization keeps it.'));
  c.appendChild(el('div', 'fld-hint', 'Hidden only where your action appears; other visualizations keep it.'));

  c.appendChild(labeledSelect('Detail Model', d.detailModelId, wsOpts, v => { set({ detailModelId: v }); renderInspector(); },
    'The event-grain Model queried by POST searchdata, one row per event.', !connected, true));
  c.appendChild(textField('Detail columns', (d.detailColumns || []).join(', '),
    v => set({ detailColumns: v.split(',').map(x => x.trim()).filter(Boolean) }),
    'Meeting Id, User Name, Booked at'));
  c.appendChild(el('div', 'fld-hint', 'In order: the first becomes each row\u2019s title, a date-named one moves to the right. Add a grain suffix where you need it, e.g. Booked at.daily.'));

  // ── everything else, folded away ──
  const beh = subGroup('How it opens and pages');
  beh.body.appendChild(enumSelect('Opened by', d.trigger, [
    { value: 'action', label: 'Right-click \u2192 menu item' },
    { value: 'click', label: 'Plain left-click on the value' },
  ], v => { set({ trigger: v }); renderInspector(); render(); },
  'Right-click opens ThoughtSpot\u2019s own menu with your item added to it, and nothing reaches your code until the user picks it. Left-click fires VizPointClick straight away with no menu at all.'));
  beh.body.appendChild(enumSelect('Show as', d.presentation, [
    { value: 'modal', label: 'Modal over the board' },
    { value: 'panel', label: 'Docked grid below' },
  ], v => { set({ presentation: v }); renderInspector(); }, 'Modal = a record list, one row per record. Panel = a dense table docked under the embed.'));
  beh.body.appendChild(textField('Scope column', d.scopeColumn, v => set({ scopeColumn: v }), 'blank = every attribute'));
  beh.body.appendChild(el('div', 'fld-hint', 'Narrows the detail query to ONE clicked attribute. Leave blank so every attribute on the clicked cell is carried, which is what makes the totals reconcile.'));
  beh.body.appendChild(textField('Page size', String(d.pageSize ?? 100), v => { const n = Number(v); set({ pageSize: Number.isFinite(n) ? Math.min(1000, Math.max(1, Math.round(n))) : 100 }); renderInspector(); }, '100'));
  beh.body.appendChild(el('div', 'fld-hint', 'record_size per page. "Load more" advances record_offset, which is how you get past the 1,000-row response cap.'));
  c.appendChild(beh.el);

  const lab = subGroup('Labels and links');
  lab.body.appendChild(textField('Action label', d.actionLabel, v => { set({ actionLabel: v }); render(); }, 'View detail'));
  lab.body.appendChild(textField('Period label', d.periodLabel, v => set({ periodLabel: v }), 'This Year'));
  lab.body.appendChild(textField('A row is a\u2026', d.recordNoun, v => set({ recordNoun: v }), 'orders'));
  lab.body.appendChild(textField('Row link template', d.linkTemplate, v => set({ linkTemplate: v }),
    'https://app.example.com/meetings/{Meeting Id}'));
  lab.body.appendChild(el('div', 'fld-hint', '{Column} is replaced with that row\u2019s value, URL-encoded. Only plain http(s) links open.'));
  lab.body.appendChild(textField('\u201cView all\u201d link', d.viewAllUrl, v => set({ viewAllUrl: v }), 'https://\u2026'));
  c.appendChild(lab.el);

  const pc = subGroup('Click through to another Liveboard');
  pc.body.appendChild(labeledSelect('Detail Liveboard', d.drillLiveboardId, lbOpts, v => { set({ drillLiveboardId: v }); renderInspector(); },
    'Opened, filtered, on a point click. Leave unset to demo the record list alone.', !connected, true));
  if (d.drillLiveboardId) {
    // Same connected-gate as the actionVizIds picker above \u2014 see its comment.
    if (connected && s.liveboardId && vizCache[s.liveboardId] === undefined && !_vizLoading.has(s.liveboardId)) {
      loadViz(s.liveboardId).then(() => renderInspector());
    }
    const vizzes = vizCache[s.liveboardId] || [];
    const drillVizFailed = s.liveboardId && (vizCache[s.liveboardId] === null || vizCache[s.liveboardId]?.length === 0);
    pc.body.appendChild(labeledSelect('Drill only from', d.drillVizId, vizzes, v => set({ drillVizId: v }),
      _vizLoading.has(s.liveboardId) ? 'Loading\u2026' : drillVizFailed ? 'Visualization list failed to load' : '', !connected, true));
    if (drillVizFailed) {
      const note = el('div', 'sec-note sec-note--warn');
      note.textContent = 'Could not list this Liveboard\u2019s visualizations. ';
      const retry = el('button', 'dpre-go'); retry.type = 'button'; retry.textContent = 'Retry';
      retry.addEventListener('click', () => retryLoadViz(s.liveboardId));
      note.appendChild(retry);
      pc.body.appendChild(note);
    }
    pc.body.appendChild(el('div', 'fld-hint', 'VizPointClick fires for every viz on the board. Pick one so a chart can drill while a table opens the record list.'));
    if (d.trigger === 'click') {
      const warn = el('div', 'sec-note sec-note--warn');
      warn.textContent = 'Opened by is set to left-click, so the record list owns the click and this drill will not fire. Switch to right-click to run both on one board.';
      pc.body.appendChild(warn);
    }
  }
  c.appendChild(pc.el);

  const sec = el('div', 'sec-note sec-note--warn');
  sec.textContent = 'Runtime filters are not a security boundary, they are visible and editable in the URL. The detail rows are safe because searchdata runs under the viewer\u2019s own token, so RLS applies to them.';
  c.appendChild(sec);

  const count = [d.enabled, d.summaryModelId, d.measureColumn, d.detailModelId, (d.detailColumns || []).length, d.drillLiveboardId].filter(Boolean).length;
  return accordion('Drill-through', count, c, true);
}


// ═══ PERSONAL LIVEBOARDS — per-user editable copies as a tab strip ════════════
// End users make their own copy (or copies) of a standard liveboard via POST metadata/copyobject; the
// copies live next to it as a tab strip and each is a full, user-owned, editable clone. Copies are
// keyed by the SOURCE liveboard id (repeatable for any board) and scoped to the connected user
// (multi-user by construction). state.liveboardId always stays the Standard/source board (tab #1);
// only the RENDERED config points at the active copy — the enterDrill() clone-the-config pattern.
const PLB_SECTIONS = ['liveboard', 'liveboard-custom', 'ai-highlights'];

/** The liveboard id the embed should actually render: the active copy when one is selected, else Standard. */
function effectiveLiveboardId(s) {
  return (s.personalLb?.enabled && s.personalLb.activeCopyId) || s.liveboardId;
}

/** True when the tab strip should be visible (feature on, connected, a source board picked, not drilling). */
function personalStripVisible(s) {
  return !!(s.personalLb?.enabled && connected && !drillParent
    && PLB_SECTIONS.includes(s.section) && s.liveboardId);
}

/** The compact tab label: an explicit nickname, else the title minus the "{stdName} — " prefix. */
function copyLabel(c, stdName) {
  if (c.label) return c.label;
  const t = c.title || 'Copy';
  const pre = stdName ? `${stdName} — ` : '';
  return pre && t.startsWith(pre) ? t.slice(pre.length) : t;
}

/** Paint/refresh the tab strip: Standard (tab #1) · one tab per copy · ＋ Personalize (Standard only). */
function renderPersonalStrip() {
  const strip = $('#personal-lb-strip');
  if (!strip) return;
  const s = getState();
  if (!personalStripVisible(s)) { strip.hidden = true; strip.innerHTML = ''; return; }
  strip.hidden = false;
  strip.innerHTML = '';

  const active = s.personalLb.activeCopyId;
  const copies = s.personalLb.copies[s.liveboardId] || [];
  const stdName = discovered.liveboards.find(lb => lb.id === s.liveboardId)?.name || '';

  // Tab #1 — always the Standard board.
  const std = el('button', 'plb-tab plb-tab--standard' + (!active ? ' active' : ''));
  const stdLbl = el('span', 'plb-tab-name'); stdLbl.textContent = 'Standard'; std.appendChild(stdLbl);
  std.title = 'The shared standard liveboard';
  std.addEventListener('click', () => switchPersonalTab(''));
  strip.appendChild(std);

  // One tab per copy: short label (nickname or derived), full title as tooltip, double-click to rename,
  // inline two-click delete. Labels/titles are REST/user data → textContent, never innerHTML.
  copies.forEach(c => {
    const tab = el('button', 'plb-tab' + (c.id === active ? ' active' : ''));
    tab.title = c.title || c.id;
    const name = el('span', 'plb-tab-name'); name.textContent = copyLabel(c, stdName); tab.appendChild(name);
    // Debounce the switch so a double-click can cancel it and rename in place (a switch re-renders the
    // strip, which would otherwise detach this tab before the dblclick fires).
    tab.addEventListener('click', () => {
      clearTimeout(plbClickTimer);
      plbClickTimer = setTimeout(() => switchPersonalTab(c.id), 200);
    });
    tab.addEventListener('dblclick', ev => {
      clearTimeout(plbClickTimer);
      ev.preventDefault(); ev.stopPropagation();
      startRenameCopy(tab, name, c);
    });

    const armed = plbArmedDelete === c.id;
    const x = el('span', 'plb-tab-close' + (armed ? ' armed' : ''));
    x.textContent = armed ? 'Delete?' : '✕';
    x.title = armed ? 'Click again to confirm delete' : 'Delete this copy';
    x.addEventListener('click', ev => { ev.stopPropagation(); onDeleteClick(c); });
    tab.appendChild(x);
    strip.appendChild(tab);
  });

  // Skeleton placeholder while discovery is in flight (first paint after connect / board change).
  if (plbDiscovering) strip.appendChild(el('span', 'plb-skel'));

  // ＋ Personalize — only on Standard (no copies-of-copies). Full CTA only when there are no copies yet;
  // once copies exist it shrinks to a quiet "＋" so it stops competing with the board's own controls.
  if (!active) {
    const hasCopies = copies.length > 0;
    const add = el('button', 'plb-add' + (hasCopies ? '' : ' plb-add--cta'));
    add.textContent = hasCopies ? '＋' : '＋ Personalize';
    add.title = 'Make your own editable copy of this liveboard';
    add.addEventListener('click', () => personalizeFlow(add));
    strip.appendChild(add);
  }

  // Fade the right edge only when the tabs actually overflow the strip.
  strip.classList.toggle('plb-strip--overflow', strip.scrollWidth > strip.clientWidth + 1);
}

/** Inline-rename a copy's tab: swap the label for a text input; commit on Enter/blur, cancel on Esc. */
function startRenameCopy(tab, nameSpan, copy) {
  if (tab.querySelector('.plb-rename-input')) return;
  const stdName = discovered.liveboards.find(lb => lb.id === getState().liveboardId)?.name || '';
  const input = el('input', 'plb-rename-input');
  input.value = copyLabel(copy, stdName);
  input.maxLength = 60;
  nameSpan.replaceWith(input);
  input.focus(); input.select();
  let cancelled = false;
  input.addEventListener('click', ev => ev.stopPropagation());
  input.addEventListener('keydown', ev => {
    if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); }
    else if (ev.key === 'Escape') { ev.preventDefault(); cancelled = true; renderPersonalStrip(); }
  });
  input.addEventListener('blur', () => { if (!cancelled) saveCopyLabel(copy.id, input.value.trim()); });
}

/** Persist a copy's display nickname (empty clears it → derived label shows). Local to this browser. */
function saveCopyLabel(id, label) {
  const s = getState();
  const sourceId = s.liveboardId;
  const list = (s.personalLb.copies[sourceId] || []).map(c => c.id === id ? { ...c, label } : c);
  setState({ personalLb: { ...s.personalLb, copies: { ...s.personalLb.copies, [sourceId]: list } } });
  logEvent('Personalize', `renamed ${id} → "${label || '(cleared)'}"`);
  renderPersonalStrip();
  refreshCode();
}

/** First ✕ click arms the tab (shows "Delete?"); a second click within 3s deletes it. */
function onDeleteClick(copy) {
  if (plbArmedDelete === copy.id) {
    clearTimeout(plbArmedTimer);
    plbArmedDelete = '';
    deleteCopy(copy);
    return;
  }
  plbArmedDelete = copy.id;
  renderPersonalStrip();
  clearTimeout(plbArmedTimer);
  plbArmedTimer = setTimeout(() => { plbArmedDelete = ''; renderPersonalStrip(); }, 3000);
}

/** Switch the active tab (‘’ = Standard) and re-render the embed at the effective board. */
function switchPersonalTab(copyId) {
  const s = getState();
  if ((s.personalLb.activeCopyId || '') === (copyId || '')) return; // no-op if already active
  setState({ personalLb: { ...s.personalLb, activeCopyId: copyId } });
  render();          // re-embeds with effectiveLiveboardId(); render() repaints the strip
  refreshCode();
}

/** If a copy was just created, open it in Edit mode once it renders (the “personalize now” moment). */
function maybeOpenCreatedCopyForEdit() {
  if (!justCreatedCopyId) return;
  const s = getState();
  if (s.personalLb.activeCopyId !== justCreatedCopyId) { justCreatedCopyId = ''; return; }
  justCreatedCopyId = '';
  try { currentEmbed?.trigger(HostEvent.Edit); logEvent('HostEvent', 'Edit (new personal copy)'); }
  catch (e) { logEvent('HostEvent', `✗ Edit: ${e.message}`); }
}

/** ＋ Personalize: copyobject → tag → cache + switch to the new copy → open it editable. */
async function personalizeFlow(btn) {
  const s = getState();
  if (!s.host || !s.liveboardId) { toast('Connect and pick a liveboard first.'); return; }
  if (s.personalLb.activeCopyId) { toast('Switch to the Standard board before personalizing.'); return; }
  const sourceId = s.liveboardId;
  const stdName = (discovered.liveboards.find(lb => lb.id === sourceId)?.name) || 'Liveboard';
  const existing = s.personalLb.copies[sourceId] || [];
  const who = currentUserName || 'me';
  const title = `${stdName} — ${who} #${existing.length + 1}`;

  if (btn) { btn.disabled = true; btn.classList.add('loading'); btn.textContent = '⋯ Creating'; }
  const done = showBusy('Creating your personal copy…');
  logEvent('Personalize', `copyobject ← ${sourceId} → "${title}"`);
  try {
    const cp = await Discovery.copyLiveboard(s.host, sourceId, title);
    if (!cp.ok) {
      done();
      if (cp.status === 403) toast('Not allowed to copy this liveboard — you need at least view access. (copyobject needs 10.3.0.cl+.)', 'error');
      else toast(`Copy failed: ${cp.error}`, 'error');
      logEvent('Personalize', `✗ copyobject: ${cp.error}`);
      return;
    }
    // Tag it (best-effort — keep the copy either way):
    //  • Personal        → re-discoverable + excluded from the source-board picker.
    //  • src:<sourceId>  → records WHICH board this is a copy of, so discovery attributes it by tag, not title.
    const tag = s.personalLb.tag || 'Personal';
    const srcTag = Discovery.sourceTag(sourceId);
    const tagRes = await Discovery.assignTags(s.host, cp.id, [tag, srcTag]);
    if (!tagRes.ok) logEvent('Personalize', `⚠ tags [${tag}, ${srcTag}] not assigned (${tagRes.error}) — copy kept; discovery falls back to owner+name.`);

    // Update the per-source cache, switch to the new copy, and flag it to open editable on render.
    const cur = getState();
    const prior = cur.personalLb.copies[sourceId] || [];
    const copies = [...prior, { id: cp.id, title, label: `Copy ${prior.length + 1}` }];
    justCreatedCopyId = cp.id;
    setState({ personalLb: { ...cur.personalLb, copies: { ...cur.personalLb.copies, [sourceId]: copies }, activeCopyId: cp.id } });
    logEvent('Personalize', `✓ created ${cp.id}`);
    done('✓ Personal copy created', 'success');
    render();
    refreshCode();
  } catch (e) {
    done(); toast(`Copy failed: ${e.message}`, 'error'); logEvent('Personalize', `✗ ${e.message}`);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteCopy(copy) {
  const s = getState();
  const sourceId = s.liveboardId;
  const done = showBusy('Deleting copy…');
  logEvent('Personalize', `delete ${copy.id}`);
  const res = await Discovery.deleteLiveboard(s.host, copy.id);
  if (!res.ok) { done(); toast(`Delete failed: ${res.error}`, 'error'); logEvent('Personalize', `✗ delete: ${res.error}`); return; }
  const cur = getState();
  const remaining = (cur.personalLb.copies[sourceId] || []).filter(c => c.id !== copy.id);
  const wasActive = cur.personalLb.activeCopyId === copy.id;
  setState({ personalLb: { ...cur.personalLb,
    copies: { ...cur.personalLb.copies, [sourceId]: remaining },
    activeCopyId: wasActive ? '' : cur.personalLb.activeCopyId } });
  done('✓ Copy deleted', 'success');
  render();      // if the active copy was deleted we land back on Standard
  refreshCode();
}

/**
 * Rebuild the current board's copy list from ThoughtSpot (owner + tag scoped), reconciled against the
 * persisted cache + this board's naming prefix so only THIS source board's copies show. Runs on connect
 * and whenever the source liveboard changes. Keeps the feature repeatable per board and per user.
 */
async function refreshPersonalCopies() {
  const s = getState();
  if (!s.personalLb.enabled || !s.host || !connected || !s.liveboardId) return;
  const sourceId = s.liveboardId;
  const tag = s.personalLb.tag || 'Personal';
  // Same in-flight fence as connect() (which launches this fire-and-forget, so nothing else is
  // awaiting it): this writes the session identity AND persisted state, so a response that arrives
  // after the user switched hosts would put host A's login into a live host-B session — which then
  // scopes its owner-filtered tag search to A's login, the exact cross-user leak the comment below
  // warns about — and would serialise A's copy GUIDs into host B's share link. The connectSeq leg
  // is load-bearing on top of the host check: a re-Connect to the SAME host is also a new session.
  const host = s.host;
  const seq = connectSeq;
  const isStale = () => seq !== connectSeq || getState().host !== host;
  plbDiscovering = true; renderPersonalStrip();
  try {
    // Resolve the scoping identity lazily (covers enabling the feature AFTER connect). Without it we
    // must NOT query — an owner-less tag search would surface other users' copies (a cross-user leak).
    if (!currentUserLogin) {
      const u = await Discovery.getCurrentUser(host);
      if (isStale()) return; // a newer connect owns the session — this identity is the wrong host's
      if (u.ok) { currentUserLogin = u.userId || u.userName || ''; if (u.displayName) currentUserName = u.displayName; }
    }
    if (!currentUserLogin) { logEvent('Personalize', '⚠ could not resolve current user — copy discovery skipped'); return; }
    const r = await Discovery.listPersonalCopies(host, sourceId, { userName: currentUserLogin, tag });
    if (isStale()) return; // ditto — never persist one host's copy GUIDs into another host's state
    if (!r.ok) { logEvent('Personalize', `⚠ copy discovery failed: ${r.error}`); return; }

    const cur = getState();
    const cached = cur.personalLb.copies[sourceId] || [];
    const cachedById = new Map(cached.map(c => [c.id, c]));
    const stdName = discovered.liveboards.find(lb => lb.id === sourceId)?.name || '';
    const prefix = stdName ? `${stdName} — ` : '';
    const srcTag = Discovery.sourceTag(sourceId);
    // A live copy belongs to THIS board if it carries this board's src:<guid> tag (authoritative,
    // rename-proof). Fall back to the local cache or the title prefix only for legacy copies made before
    // the src tag existed. Preserve any locally-set nickname from the cache so a rename survives re-discovery.
    const reconciled = r.copies
      .filter(c => !(c.tags || []).some(t => t.startsWith('pcopy:'))) // the Personal-copy option's objects are not ours
      .filter(c => (c.tags || []).includes(srcTag) || cachedById.has(c.id) || (prefix && c.title.startsWith(prefix)))
      .map(c => ({ id: c.id, title: c.title, label: cachedById.get(c.id)?.label || '' }));
    const liveIds = new Set(r.copies.map(c => c.id));
    setState({ personalLb: { ...cur.personalLb,
      copies: { ...cur.personalLb.copies, [sourceId]: reconciled },
      // If the active copy was deleted in another session, fall back to Standard.
      activeCopyId: liveIds.has(cur.personalLb.activeCopyId) ? cur.personalLb.activeCopyId : '' } });
  } finally {
    // Cleared unconditionally, including on the stale paths above. Deliberate: gating it on
    // !isStale() would leave the spinner stuck forever whenever the newer connect returns early
    // (e.g. host B has no liveboardId), and a spinner that stops a beat early is only cosmetic.
    plbDiscovering = false;
    renderPersonalStrip();
  }
}

// ═══ SDK CODE VIEW — full, runnable snippet ═══════════════════════════════════
// S74: EmbedEvent.Error → a host-side banner. Live, or commented out when no error option is set.
// Live payloads arrive as { type, data: { errorType, message: [{ message }], code?, severity? } };
// the typings say flat { errorType, message, code, severity } — the handler normalises both.
function errorHandlerLines(live) {
  const lines = [
    '// Show ThoughtSpot errors in YOUR UI. The payload arrives wrapped ({ type, data: { message: [{ message }] } })',
    '// or flat ({ errorType, message, code, severity }) depending on version — normalise both.',
    'embed.on(EmbedEvent.Error, (e) => {',
    '  const err = e?.data ?? e;',
    '  const msg = [].concat(err?.message ?? []).map(m => m?.message ?? m).join(\' \');',
    '  if (String(err?.code) === \'429\' || /too many requests|\\b429\\b/i.test(msg)) {',
    '    showTsBanner(\'Analytics is busy. Retrying in a moment.\', \'warn\'); // rate limited: back off, do not re-init',
    '  } else if (/^SEV ?1$/i.test(String(err?.severity ?? \'\'))) {',
    '    showTsBanner(msg || \'Analytics failed to load.\', \'error\');',
    '  } else {',
    '    showTsBanner(msg || \'Something went wrong in analytics.\', \'warn\');',
    '  }',
    '});',
    'function showTsBanner(text, level) {',
    '  let b = document.getElementById(\'ts-error-banner\');',
    '  if (!b) { b = document.createElement(\'div\'); b.id = \'ts-error-banner\'; b.setAttribute(\'role\', \'alert\'); document.body.prepend(b); }',
    '  b.dataset.level = level;',
    '  b.textContent = text; // textContent, never innerHTML: the message is ThoughtSpot-supplied',
    '}',
  ];
  return live ? lines : ['// Optional (turn on under Custom styles → Error messages):', ...lines.map(l => `// ${l}`)];
}
// The host + auth half of every generated init() block. Shared by generateCode() and
// spotterMcpCode() so a copied snippet always targets the user's live host and auth mode.
function sdkInitAuthLines(s, esc) {
  const lines = [`  thoughtSpotHost: '${esc(s.host) || 'https://your-instance.thoughtspot.cloud'}',`, `  authType: AuthType.${s.authType},`];
  if (s.authType !== 'None') {
    lines.push('  autoLogin: true,');
    lines.push('  // PROD: do NOT let the browser choose the user. Your token endpoint must derive the');
    lines.push('  // identity from a verified server session (SSO/cookie), never from the request body.');
    lines.push('  getAuthToken: () => fetch(\'/api/auth/token\', { method: \'POST\' }).then(r => r.json()).then(d => d.token),');
  }
  return lines;
}
function generateCode() {
  const s = getState();
  if (s.section === 'ai-insights') return aiInsightsCode(s);
  if (s.section === 'spotter-chat') return spotterMcpCode(s);
  const m = META[s.section];
  // Escape backslashes then single quotes so values with apostrophes don't break the JS snippet.
  // Also escapes line terminators: a shared-link string with a raw \n would otherwise break out of a
  // '…' literal or a `// …` comment line in the generated snippet and become live code.
  const esc = str => String(str).replace(/\\/g, '\\\\').replace(/'/g, "\\'")
    .replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  // A standalone saved Answer renders through SearchEmbed (not LiveboardEmbed), so the
  // generated snippet must import and instantiate the class we actually use at runtime.
  const embedCls = (s.section === 'viz' && s.answerId) ? 'SearchEmbed' : m.cls;
  const lbishSection = ['liveboard', 'liveboard-custom', 'viz', 'ai-highlights'].includes(s.section);
  const exportMenu = lbishSection && s.exportOpts?.menuAction;
  const pickerMenu = lbishSection && s.exportOpts?.pickerAction;
  const dateBtn = lbishSection && s.dateBtn?.enabled;
  const dispBy = displayByActive(s) ? s.displayBy : null;
  const plbOn = ['liveboard', 'liveboard-custom', 'ai-highlights'].includes(s.section) && s.personalLb?.enabled;
  // The drill-through demo emits its own custom action AND its own handlers, so it must be part of
  // the import gating — without it the snippet references CustomActionsPosition / CustomActionTarget
  // / HostEvent / RuntimeFilterOp that were never imported and throws ReferenceError on paste.
  const dtOn = s.section === 'drillthrough' && s.drill?.enabled;
  const dtAction = dtOn && s.drill.summaryModelId && s.drill.measureColumn ? s.drill : null;
  // The VizPointClick drill leg only exists when a left-click is NOT already claimed by the record
  // list and a detail board is configured — mirror the runtime condition exactly.
  const dtPointDrill = dtOn && s.drill.trigger !== 'click' && !!s.drill.drillLiveboardId;
  // Edit Columns / Personal copy emit their own self-contained snippets after init().
  const ccOn = s.section === 'custom-columns';
  const pcOn = s.section === 'personal-copy';
  const lockOn = ccOn || pcOn;
  const importNames = ['init', 'AuthType', embedCls, 'EmbedEvent'];
  if (!pcOn && (s.customActions.length || exportMenu || pickerMenu || dateBtn || dtAction || dispBy || ccOn)) importNames.push('CustomActionsPosition', 'CustomActionTarget');
  if (pcOn) importNames.push('Action');
  const cfbActiveFilters = s.section === 'liveboard-custom'
    ? Object.entries(cfbSelected).filter(([, v]) => v && v.length)
    : [];
  const drillAction = s.customActions.find(a => a.type === 'drill');
  if (!lockOn && (s.activeFilters.length || cfbActiveFilters.length || drillAction || dateBtn || dtPointDrill)) importNames.push('HostEvent', 'RuntimeFilterOp');
  if (!lockOn && (hiddenActionKeys(s).length || s.disabledActions.length)) importNames.push('Action');
  if (s.section === 'fullapp') importNames.push('Page');
  if (SPOTTER_VERSIONS.slice(1).includes((s.flags[s.section] || {}).spotterExperienceVersion)) importNames.push('SpotterExperienceVersion');
  if (s.section === 'spotter-audience') importNames.push('CustomActionsPosition', 'CustomActionTarget');
  if (s.section === 'ai-highlights') importNames.push('HostEvent');
  if (plbOn) importNames.push('HostEvent');
  if (dispBy) importNames.push('HostEvent');
  if (hostHeaderOn(s)) importNames.push('HostEvent');

  const L = [];
  L.push(`import {\n  ${[...new Set(importNames)].join(', ')}\n} from '@thoughtspot/visual-embed-sdk';`);
  L.push('');
  // init()
  const initLines = sdkInitAuthLines(s, esc);
  if (hasStyles(s) || hasContent(s) || s.styles.iconSpriteUrl) {
    initLines.push('  customizations: {');
    if (s.styles.iconSpriteUrl) {
      // A sibling of style: — a short sprite example rides along as comments in the generated code.
      initLines.push('    // Sprite file: <svg xmlns="http://www.w3.org/2000/svg" style="display:none">');
      initLines.push('    //   <symbol id="rd-icon-spotter" viewBox="0 0 24 24"><path d="…"/></symbol>');
      initLines.push('    // </svg>   — each <symbol> id replaces the ThoughtSpot icon with that id. Failures are silent.');
      initLines.push(`    iconSpriteUrl: '${esc(s.styles.iconSpriteUrl)}', // https + CORS + CSP connect-src & img-src allowlist; symbol id rd-icon-spotter (tile + chat)`);
    }
    if (hasStyles(s)) {
      initLines.push('    style: {');
      // customCSSUrl loads first; inline customCSS overrides it. The URL host must be allowed
      // in the instance's CSP style-src (Develop → Security settings).
      if (s.styles.cssUrl) initLines.push(`      customCSSUrl: '${esc(s.styles.cssUrl)}', // host must be allowlisted in TS CSP style-src`);
      const cssRules = effectiveCssRules(s);
      const perViz = drillPerVizCssRules(s);
      if (Object.keys(s.styles.variables).length || Object.keys(cssRules).length) {
        initLines.push('      customCSS: {');
        if (Object.keys(s.styles.variables).length) { initLines.push('        variables: {'); Object.entries(s.styles.variables).forEach(([k, v]) => initLines.push(`          '${esc(k)}': '${esc(v)}',`)); initLines.push('        },'); }
        if (Object.keys(cssRules).length) {
          initLines.push('        rules_UNSTABLE: {');
          if (hostActionsOn(s)) initLines.push('          // UNSTABLE internal class: hides the native action row (star, AI Highlights, Share, ...). Keeps the filter chips.');
          if (hostHeaderOn(s)) initLines.push('          // UNSTABLE internal class: hides the native tab bar (hideTabPanel would break HostEvent.SetActiveTab).');
          if (Object.keys(perViz).length) initLines.push('          // Hide "Show underlying data" only in menus that also offer the drill-through action.');
          Object.entries(cssRules).forEach(([sel, decls]) => { initLines.push(`          '${esc(sel)}': {`); Object.entries(decls).forEach(([p, v]) => initLines.push(`            '${esc(p)}': '${esc(v)}',`)); initLines.push('          },'); });
          initLines.push('        },');
        }
        initLines.push('      },');
      }
      initLines.push('    },');
    }
    if (hasContent(s)) {
      // content.* relabels on-screen UI text only — server-rendered exports (CSV/XLSX/PDF) are unaffected.
      initLines.push('    content: { // Beta: UI-text relabels (system text only; not exports)');
      if (Object.keys(s.styles.strings).length) { initLines.push('      strings: { // literal, case-sensitive, replaces every occurrence'); Object.entries(s.styles.strings).forEach(([k, v]) => initLines.push(`        '${esc(k)}': '${esc(v)}',`)); initLines.push('      },'); }
      if (Object.keys(s.styles.stringIDs).length) { initLines.push('      stringIDs: { // precise per-ID overrides; win over strings on conflict'); Object.entries(s.styles.stringIDs).forEach(([k, v]) => initLines.push(`        '${esc(k)}': '${esc(v)}',`)); initLines.push('      },'); }
      initLines.push('    },');
    }
    initLines.push('  },');
  }
  const errO = s.errorOpts || {};
  if (errO.suppressErrorAlerts) initLines.push('  suppressErrorAlerts: true, // no SDK alert() pop-ups — handle EmbedEvent.Error yourself (below)');
  if (errO.loginFailedMessage) initLines.push(`  loginFailedMessage: '${esc(escHtml(errO.loginFailedMessage))}', // the SDK inserts this as HTML — keep it plain text, escaped`);
  L.push(`init({\n${initLines.join('\n')}\n});`);
  L.push('// Call init() ONCE per page, not per tab: each call re-authenticates. For host-app tabs, keep');
  L.push('// each tab\'s embed alive (hide/show) or debounce tab switches instead of re-initialising.');
  L.push('');
  if (lockOn) { L.push(...(ccOn ? customColumnsLines(s, esc) : personalCopyLines(s, esc))); return L.join('\n'); }
  // embed
  const opt = [];
  opt.push('  frameParams: {},');
  if (s.section === 'search') { opt.push(`  dataSources: ['${esc(s.worksheetId)}'],`); if (s.searchTokenString) opt.push(`  searchOptions: { searchTokenString: '${esc(s.searchTokenString)}', executeSearch: ${s.executeSearch} },`); }
  if (s.section === 'spotter' || s.section === 'spotter-audience') opt.push(`  worksheetId: '${esc(s.worksheetId)}',`);
  if (s.section === 'spotter-audience') opt.push('  customActions: [', "    { id: 'create-audience', name: 'Create audience', position: CustomActionsPosition.PRIMARY, target: CustomActionTarget.ANSWER },", '  ],');
  // Masterpieces is on by default; the flags loop below emits the explicit `false` when it's toggled off.
  const masterpiecesOn = (s.flags[s.section] || {}).isLiveboardMasterpiecesEnabled !== false;
  if (s.section === 'liveboard' || s.section === 'liveboard-custom' || s.section === 'ai-highlights' || s.section === 'drillthrough') {
    opt.push('  liveboardV2: true,');
    if (masterpiecesOn) opt.push('  isLiveboardMasterpiecesEnabled: true,');
    opt.push(`  liveboardId: '${esc(s.liveboardId)}',`);
  }
  if (s.section === 'viz') {
    if (s.answerId) opt.push(`  answerId: '${esc(s.answerId)}',`, '  hideSearchBar: true,');
    else opt.push('  liveboardV2: true,', '  isLiveboardMasterpiecesEnabled: true,', `  liveboardId: '${esc(s.liveboardId)}',`, `  vizId: '${esc(s.vizId)}',`);
  }
  if (s.section === 'fullapp') { const pid = (s.flags.fullapp || {}).pageId || 'Home'; opt.push('  showPrimaryNavbar: false,', `  pageId: Page.${pid},`); }
  // The ids doRender spreads AFTER ...flags cannot be overridden at runtime, so the snippet must not
  // let a flag override them either. `flags` keys are NOT whitelisted by state.js (any key name
  // survives sanitize), so a shared link carrying flags.<section>.liveboardId would otherwise render
  // the picked board while generating code aimed at the attacker's — the copied snippet and the tool
  // would disagree about which object the user is looking at. Keep this set in lockstep with the
  // constructors in js/embed.js.
  const pinnedKeys = new Set(['pageId']);
  if (hostHeaderOn(s)) Object.keys(hostFlags(s)).forEach(k => pinnedKeys.add(k));
  if (['liveboard', 'liveboard-custom', 'ai-highlights', 'drillthrough'].includes(s.section)) pinnedKeys.add('liveboardId');
  if (s.section === 'viz') {
    if (s.answerId) { pinnedKeys.add('answerId'); pinnedKeys.add('hideSearchBar'); }
    else { pinnedKeys.add('liveboardId'); pinnedKeys.add('vizId'); }
  }
  const chatCfg = []; // spotterChatConfig members, emitted as ONE object (two separate keys would overwrite each other)
  Object.entries(s.flags[s.section] || {}).forEach(([k, v]) => { if (pinnedKeys.has(k)) return; if (k === 'visibleVizs' && displayByInitialConfig(s).visibleVizs) return; if (k === 'isLiveboardMasterpiecesEnabled' && v === true) return;
    // Mirrors mapSpotterFlags() in embed.js: enum key → SpotterExperienceVersion.<KEY>, the panel toggle nests in spotterChatConfig.
    if (k === 'spotterExperienceVersion') { if (SPOTTER_VERSIONS.slice(1).includes(v)) opt.push(`  spotterExperienceVersion: SpotterExperienceVersion.${v}, // new Spotter experience — needs cluster 26.11+ with it enabled by an admin`); return; }
    if (k === 'openSpotterOnLiveboardByDefault' || k === 'enableStarterPrompts') { if (typeof v === 'boolean') chatCfg.push(`${k}: ${v}`); return; }
    opt.push(`  ${k}: ${JSON.stringify(v)},`); });
  const pillQs = sqPillQuestions(s);
  if (pillQs.length) {
    if (!chatCfg.includes('enableStarterPrompts: true')) chatCfg.push('enableStarterPrompts: true');
    chatCfg.push(`starterPrompts: { enable: true, quick: { questions: [${pillQs.slice(0, 4).map(q => `{ prompt: ${JSON.stringify(q)} }`).join(', ')}] } }`);
  }
  if (chatCfg.length) opt.push(`  spotterChatConfig: { ${chatCfg.join(', ')} },`);
  if (hostActionsOn(s)) opt.push('  isLiveboardHeaderSticky: false, // else the sticky header draws a faded duplicate chip row once the native action row is hidden');
  if (hostHeaderOn(s)) opt.push('  showLiveboardTitle: false, // you render the title; keeps the native filter chips (hideLiveboardHeader would drop them)', '  hideTabPanel: false, // must stay false: true makes HostEvent.SetActiveTab a silent no-op');
  const hiddenKeys = hiddenActionKeys(s);
  if (hiddenKeys.length) opt.push(`  hiddenActions: [${hiddenKeys.map(a => `Action.${a}`).join(', ')}],`);
  if (s.disabledActions.length) opt.push(`  disabledActions: [${s.disabledActions.map(a => `Action.${a}`).join(', ')}],`);
  if (s.disabledActions.length && s.disabledActionReason) opt.push(`  disabledActionReason: '${esc(s.disabledActionReason)}',`);
  const dbVisible = displayByInitialConfig(s).visibleVizs;
  if (dbVisible) opt.push(`  visibleVizs: [${dbVisible.map(v => `'${esc(v)}'`).join(', ')}], // "Display by": start on the first option's table`);
  if (s.customActions.length || exportMenu || pickerMenu || dateBtn || dtAction || dispBy) {
    opt.push('  customActions: [');
    s.customActions.forEach(a => opt.push(`    { id: '${esc(a.id)}', name: '${esc(a.label)}', position: CustomActionsPosition.${a.pos || 'PRIMARY'}, target: CustomActionTarget.${a.target || 'LIVEBOARD'} },`));
    if (exportMenu) opt.push(`    { id: 'export', name: '${esc(s.exportOpts.actionLabel || 'Preconfigured pdf download')}', position: CustomActionsPosition.MENU, target: CustomActionTarget.LIVEBOARD },`);
    if (pickerMenu) opt.push(`    { id: 'export-customize', name: '${esc(s.exportOpts.pickerLabel || 'Customize Export')}', position: CustomActionsPosition.MENU, target: CustomActionTarget.LIVEBOARD },`);
    if (dateBtn) opt.push(`    { id: '${DATE_ACTION_ID}', name: 'Date', position: CustomActionsPosition.PRIMARY, target: CustomActionTarget.LIVEBOARD },`);
    if (dispBy) {
      const ids = (dispBy.mode === 'vizs' ? dispBy.options.map(o => o.value) : dispBy.attachVizIds).map(v => `'${esc(v)}'`).join(', ');
      opt.push(`    { id: '${DISPLAY_BY_ACTION_ID}', name: '${esc(dispBy.label || 'Display by')}', position: CustomActionsPosition.PRIMARY,`);
      opt.push(ids ? `      target: CustomActionTarget.VIZ, metadataIds: { vizIds: [${ids}] } }, // sits ON the table tile(s)` : '      target: CustomActionTarget.LIVEBOARD },');
    }
    // Mirrors buildEmbedCustomActions(): the scoping keys are a UNION, so pinned vizIds must
    // REPLACE modelColumnNames — sending both puts the action on every viz built on the column.
    if (dtAction) {
      const pinnedIds = (dtAction.actionVizIds || []).map(v => `'${esc(v)}'`).join(', ');
      opt.push(`    { id: '${DT_ACTION_ID}', name: '${esc(dtAction.actionLabel || 'View detail')}', position: CustomActionsPosition.CONTEXTMENU, target: CustomActionTarget.VIZ,`);
      if (pinnedIds) opt.push(`      metadataIds: { vizIds: [${pinnedIds}] }, // ONLY these visualizations — do not also send dataModelIds (keys are OR'd)`);
      else opt.push(`      dataModelIds: { modelColumnNames: ['${esc(dtAction.summaryModelId)}::${esc(dtAction.measureColumn)}'] },`);
      opt.push('    },');
    }
    opt.push('  ],');
  }
  if (s.runtimeParameters.length) { opt.push('  runtimeParameters: ['); s.runtimeParameters.forEach(p => opt.push(`    { name: '${esc(p.name)}', value: '${esc(p.value)}' },`)); opt.push('  ],'); }
  if (errO.showAlerts === false) opt.push('  showAlerts: false, // hide ThoughtSpot\'s in-embed alert banners');
  if (s.styles.exposeIds) opt.push('  exposeTranslationIDs: true, // debug: renders every label as <string[stringID]> to discover IDs — remove in production');

  // `let` when Personal liveboards is on so switchBoard() can reassign `embed` on a tab click.
  L.push(`${plbOn ? 'let' : 'const'} embed = new ${embedCls}('#ts-embed-container', {\n${opt.join('\n')}\n});`);
  if (dtOn) {
    const d = s.drill;
    L.push('');
    L.push('// -- Drill-through helpers ---------------------------------------------------');
    L.push('// ThoughtSpot reports a bucketed attribute wrapped in its bucket - "Day(Order Date)" - with a RAW');
    L.push('// EPOCH value. The wrapper is a DISPLAY name: it is neither a search token (the query is rejected');
    L.push('// as "Bad tokens") nor a filterable column, so it must be stripped before either use.');
    L.push('const tsBucket = (name) => {');
    L.push('  const m = /^(Day|Week|Month|Quarter|Year|Hour|Minute|Second)\\((.+)\\)$/i.exec(String(name).trim());');
    L.push('  return m ? { bucket: m[1].toLowerCase(), column: m[2] } : { bucket: \'\', column: String(name) };');
    L.push('};');
    // The date helpers below are emitted from the LIVE functions' own source (and the live regex)
    // rather than re-typed here: a hand copy drifted once already (S46 — its date-name regex lost
    // qtr|timestamp|dt). Each is self-contained (only Number/Math/Date/String), so it pastes as is.
    L.push(`const tsDateName = (c) => ${CFB_DATE_NAME_RE}.test(c);`);
    L.push('// `known` = the caller already PROVED this is a date column (ThoughtSpot wrapped it in a');
    L.push('// bucket). The magnitude window is only a heuristic for unwrapped columns, and it starts at');
    L.push('// 1973-03-03 - on a proven date it would drop every earlier day as an unrecognised string.');
    L.push(`const tsEpochSec = ${dtEpochSec};`);
    L.push('// Inclusive last second of the bucket, in UTC - local midnight offsets the value by the viewer\'s');
    L.push('// timezone and the filter silently misses.');
    L.push(`const tsBucketEnd = ${dtBucketEndSec};`);
    L.push('// The search parser wants MM/DD/YYYY here: \'2026-01-29\' and a bare 2026-01-29 are both rejected,');
    L.push('// and [Order Date].daily = \'2026-01-29\' silently returns the WRONG rows. (Locale-shaped - a');
    L.push('// non-US cluster may want DD/MM/YYYY.)');
    L.push(`const tsMDY = ${dtMDY};`);
    L.push('// The clicked CELL is in selected*; the REST of the row is in deselected*. A measure-cell click on');
    L.push('// a TABLE therefore leaves selectedAttributes EMPTY - without this fallback the query carries no');
    L.push('// scope at all and silently returns the whole model.');
    L.push('const tsAttrs = (data) => {');
    L.push('  const p = data.clickedPoint ?? data.contextMenuPoints?.clickedPoint ?? {};');
    L.push('  const a = p.selectedAttributes?.length ? p.selectedAttributes : (p.deselectedAttributes ?? []);');
    L.push('  return a.filter((x) => x?.value != null && x.value !== \'\' && x.value !== \'{Null}\');');
    L.push('};');
    L.push('// One search clause. A Week/Month/Quarter/Year bucket covers a RANGE of days, so emitting only');
    L.push('// its start would list the 1st of the month while the KPI covers the whole month. Sub-day');
    L.push('// buckets are NOT in this set: a MM/DD/YYYY literal has day granularity, so an Hour(...) range');
    L.push('// would read as the whole day anyway - the plain day clause is the honest widest-true form.');
    L.push('// CAVEAT: only the single-day form `[Col] = \'MM/DD/YYYY\'` is confirmed on a live cluster. This');
    L.push('// parser fails SILENTLY (`[Col].daily = \'…\'` returned HTTP 200 with the wrong rows), so treat an');
    L.push('// empty result from a range clause as "not understood" and retry with the day clause.');
    L.push('const TS_RANGE_BUCKETS = new Set([\'week\', \'month\', \'quarter\', \'year\']);');
    L.push('const tsClause = (name, values) => {');
    L.push('  const { bucket, column } = tsBucket(name);');
    L.push('  const starts = TS_RANGE_BUCKETS.has(bucket)');
    L.push('    ? values.map((v) => tsEpochSec(v, true)).filter((v) => v !== null) : [];');
    L.push('  if (starts.length) {');
    L.push('    // Several bucket starts span ONE range: clauses are ANDed, so an OR of disjoint ranges is');
    L.push('    // not expressible - and collapsing to the starts would scope to the 1st of each month.');
    L.push('    const lo = tsMDY(Math.min(...starts));');
    L.push('    const hi = tsMDY(Math.max(...starts.map((e) => tsBucketEnd(bucket, e))));');
    L.push('    return \'[\' + column + "] >= \'" + lo + "\' [" + column + "] <= \'" + hi + "\'";');
    L.push('  }');
    L.push('  const lit = (v) => {');
    L.push('    const e = tsEpochSec(v, !!bucket);');
    L.push('    return e !== null && (bucket || tsDateName(column)) ? tsMDY(e) : String(v).replace(/\'/g, \'\');');
    L.push('  };');
    L.push('  return values.length === 1');
    L.push('    ? \'[\' + column + "] = \'" + lit(values[0]) + "\'"');
    L.push('    : \'[\' + column + \'] = \' + values.map((v) => "\'" + lit(v) + "\'").join(\' \');');
    L.push('};');
    if (dtPointDrill) {
      L.push('// A runtime filter needs the UNDERLYING column and NUMERIC epochs (date epochs sent as strings are');
      L.push('// silently ignored). A non-Day bucket becomes a BW_INC range so a Month(...) click covers the');
      L.push('// whole month instead of collapsing to the 1st.');
      L.push('const tsFilter = (name, values, op) => {');
      L.push('  const { bucket, column } = tsBucket(name);');
      L.push('  const secs = values.map((v) => tsEpochSec(v, !!bucket));');
      L.push('  if (!values.length || !secs.every((x) => x !== null) || !(bucket || tsDateName(column))) {');
      L.push('    return { columnName: column, operator: op ?? RuntimeFilterOp.IN, values: values.map(String) };');
      L.push('  }');
      L.push('  if (bucket && bucket !== \'day\') {');
      L.push('    // A runtime filter carries epoch SECONDS, so it can range over ANY bucket, sub-day');
      L.push('    // included. Several starts span one inclusive range (BW_INC takes exactly two bounds).');
      L.push('    const lo = Math.min(...secs);');
      L.push('    const hi = Math.max(...secs.map((e) => tsBucketEnd(bucket, e)));');
      L.push('    return { columnName: column, operator: RuntimeFilterOp.BW_INC, values: [lo, hi] };');
      L.push('  }');
      L.push('  return { columnName: column, operator: op ?? RuntimeFilterOp.IN, values: secs };');
      L.push('};');
      L.push('');
      L.push('// -- Point click -> detail Liveboard, carrying the clicked point + the board\'s own filters --');
      L.push('// HostEvent.GetFilters returns a promise directly (no callback argument).');
      L.push('embed.on(EmbedEvent.VizPointClick, async ({ data }) => {');
      if (d.drillVizId) {
        L.push('  // VizPointClick fires for EVERY viz on the board - scope the drill to one.');
        L.push(`  if (data.vizId && data.vizId !== '${esc(d.drillVizId)}') return;`);
      }
      L.push('  const clicked = tsAttrs(data).map(a => tsFilter(a.column.name, [a.value]));');
      L.push('  if (!clicked.length) return;');
      L.push('  let boardFilters = [];');
      L.push('  try {');
      L.push('    const res = await embed.trigger(HostEvent.GetFilters);');
      L.push('    boardFilters = (Array.isArray(res) ? res : res?.filters ?? [])');
      L.push('      .filter(f => f.column && f.values?.length)');
      L.push('      .map(f => tsFilter(f.column, f.values, RuntimeFilterOp[f.operator]));');
      L.push('  } catch (_) { /* unsupported on this build - carry the click alone */ }');
      L.push('  embed.destroy();');
      L.push(`  new ${embedCls}('#ts-embed-container', {`);
      L.push('    frameParams: {}, liveboardV2: true,');
      L.push(`    liveboardId: '${esc(d.drillLiveboardId)}',`);
      L.push('    // Clicked attributes last so they win on a column the board also filters.');
      L.push('    runtimeFilters: [...boardFilters, ...clicked],');
      L.push('  }).render();');
      L.push('});');
    }
    L.push('');
    L.push('// -- "' + (d.actionLabel || 'View detail') + '": event-grain rows for the clicked point --');
    L.push('// searchdata runs under the VIEWER\'S token, so RLS applies to the detail rows.');
    L.push('// record_offset is what pages past the 1,000-row response cap.');
    L.push('embed.on(EmbedEvent.CustomAction, async (payload) => {');
    L.push(`  if (payload.id !== '${DT_ACTION_ID}') return;`);
    L.push('  const data = payload.data ?? {};');
    L.push('  const attrs = tsAttrs(data);');
    if (d.scopeColumn) {
      L.push(`  const scoped = attrs.filter(a => tsBucket(a.column.name).column === '${esc(dtSearchColumn(d.scopeColumn))}');`);
      L.push('  const scope = scoped.length ? scoped : attrs;');
    } else {
      L.push('  const scope = attrs;');
    }
    L.push(`  const cols = ${JSON.stringify(d.detailColumns || [])}.map(c => \`[\${c}]\`).join(' ');`);
    L.push('  const where = scope.map(a => tsClause(a.column.name, [a.value])).join(\' \');');
    L.push('  // dataModelIds.modelColumnNames scopes the action to the VISUALIZATION, not to one column,');
    L.push('  // so the cell the user clicked may be a different measure than the one this drill is about.');
    L.push('  // Take the CONFIGURED measure wherever it sits on the clicked point (selected + deselected).');
    L.push('  const point = data.clickedPoint ?? data.contextMenuPoints?.clickedPoint ?? {};');
    if (d.onlyColumn && (d.onlyColumnName || '').trim()) {
      L.push('  // Only drill from one column: names are matched as shown on the chart, ignoring case.');
      L.push(`  const only = '${esc(d.onlyColumnName.trim().toLowerCase())}';`);
      L.push('  const cell = [...(point.selectedMeasures ?? []), ...(point.selectedAttributes ?? [])]');
      L.push('    .find(c => String(c.column?.name ?? \'\').trim().toLowerCase() === only && c.value !== \'{Null}\');');
      L.push('  if (!cell) return;');
    }
    L.push('  const kpi = [...(point.selectedMeasures ?? []), ...(point.deselectedMeasures ?? [])]');
    L.push(`    .find(m => m.column?.name === '${esc(d.measureColumn)}' && m.value !== '{Null}');`);
    L.push(`  const PAGE = ${Number(d.pageSize) || 100};`);
    L.push(`  const page = async (offset) => (await fetch('${esc(s.host)}/api/rest/2.0/searchdata', {`);
    L.push('    method: \'POST\', credentials: \'include\',');
    L.push('    headers: { \'Content-Type\': \'application/json\', Accept: \'application/json\' },');
    L.push('    body: JSON.stringify({');
    L.push('      query_string: `${cols} ${where}`.trim(),');
    L.push(`      logical_table_identifier: '${esc(d.detailModelId || 'detail-model-guid')}',`);
    L.push('      data_format: \'COMPACT\', record_size: PAGE, record_offset: offset,');
    L.push('    }),');
    L.push('  })).json();');
    L.push('  // available_data_row_count is NOT the total: on 26.8.0.cl it comes back equal to the rows');
    L.push('  // in THIS page, so a FULL page tells you nothing. The only reliable end-of-data signal is a');
    L.push('  // SHORT page - page until one arrives, then reconcile against the CONFIGURED measure above.');
    L.push('  const rows = []; let columnNames = [];');
    L.push('  for (let offset = 0; ; offset += PAGE) {');
    L.push('    const c = (await page(offset)).contents?.[0] ?? {};');
    L.push('    columnNames = c.column_names ?? columnNames;');
    L.push('    const got = c.data_rows ?? [];');
    L.push('    rows.push(...got);');
    L.push('    if (got.length < PAGE) break;');
    L.push('  }');
    L.push('  renderYourGrid(columnNames, rows, kpi ? Number(kpi.value) : null);');
    L.push('});');
  }
  if (drillAction) {
    // Drill-down with filters carried over (Q4): clicked attributes + parent filters → detail board.
    L.push('');
    L.push('// Drill-down: carry the clicked point + the parent board\'s filters into a detail Liveboard.');
    L.push('// Illustrative — this re-creates the embed in place, which is what the playground does.');
    L.push('embed.on(EmbedEvent.CustomAction, (payload) => {');
    L.push(`  if (payload.id !== '${drillAction.id}') return;`);
    L.push('  const attrs = payload.data?.clickedPoint?.selectedAttributes ?? [];');
    L.push('  const clicked = attrs.map(a => ({ columnName: a.column.name, operator: RuntimeFilterOp.IN, values: [a.value] }));');
    L.push('  embed.destroy();');
    L.push(`  const detail = new ${embedCls}('#ts-embed-container', {`);
    L.push('    frameParams: {}, liveboardV2: true,');
    L.push(`    liveboardId: '${drillAction.drillLiveboardId || 'detail-liveboard-guid'}',`);
    L.push('    runtimeFilters: clicked, // plus any parent filters you are already tracking');
    L.push('  });');
    L.push('  detail.render();');
    L.push('});');
  } else if (s.customActions.length || exportMenu || pickerMenu) {
    L.push('embed.on(EmbedEvent.CustomAction, (payload) => {');
    if (exportMenu) L.push("  if (payload.id === 'export') return exportLiveboard(); // the Liveboard-menu Export action");
    if (pickerMenu) L.push("  if (payload.id === 'export-customize') return openExportDialog(); // your UI: let the user pick options, then export");
    L.push('  console.log(payload.id, payload.data);');
    L.push('});');
  }
  if (dateBtn) {
    const col = esc(s.dateBtn?.column || 'Order Date');
    L.push('');
    if ((s.dateBtn?.applyVia || 'runtime') === 'liveboard') {
      L.push('// "Date" PRIMARY button → update the VISIBLE Liveboard date filter (HostEvent.UpdateFilters).');
      L.push('// This moves the on-screen filter chip. The column must already be a filter on the board.');
      L.push('embed.on(EmbedEvent.CustomAction, (payload) => {');
      L.push(`  if (payload.id !== '${DATE_ACTION_ID}') return;`);
      L.push('  const iso = prompt(\'Date (YYYY-MM-DD)\', new Date().toISOString().slice(0, 10)); // swap for your own UI');
      L.push('  if (!iso) return;');
      L.push('  const [y, m, d] = iso.split(\'-\').map(Number);');
      L.push('  // Send a NUMERIC epoch at local NOON so the chip shows the picked day in the viewer tz');
      L.push('  // (a YYYY-MM-DD string / UTC-midnight value renders one day early west of UTC).');
      L.push('  const noon = Math.floor(new Date(y, m - 1, d, 12).getTime() / 1000);');
      L.push(`  embed.trigger(HostEvent.UpdateFilters, { filter: { column: '${col}', oper: 'EQ', values: [noon], type: 'EXACT_DATE' } });`);
      L.push('});');
    } else {
      L.push('// "Date" PRIMARY button → apply a date as an INVISIBLE runtime filter (HostEvent.UpdateRuntimeFilters).');
      L.push('// Does not touch the filter bar; ANDs with the board’s own filters. Resends the full set (replace).');
      L.push('embed.on(EmbedEvent.CustomAction, (payload) => {');
      L.push(`  if (payload.id !== '${DATE_ACTION_ID}') return;`);
      L.push('  const iso = prompt(\'Date (YYYY-MM-DD)\', new Date().toISOString().slice(0, 10)); // swap for your own UI');
      L.push('  if (!iso) return;');
      L.push('  const [y, m, d] = iso.split(\'-\').map(Number);');
      L.push('  // TS date runtime-filters take UTC epoch SECONDS as NUMBERS (not strings). Filter the whole');
      L.push('  // day [00:00:00 … 23:59:59] with BW_INC so it works for DATE and DATE_TIME columns alike.');
      L.push('  const lo = Math.floor(Date.UTC(y, m - 1, d) / 1000);');
      L.push('  const hi = Math.floor(Date.UTC(y, m - 1, d + 1) / 1000) - 1;');
      L.push(`  embed.trigger(HostEvent.UpdateRuntimeFilters, [{ columnName: '${col}', operator: RuntimeFilterOp.BW_INC, values: [lo, hi] }]);`);
      L.push('});');
    }
  }
  if (dispBy) {
    const m = dispBy.mode;
    L.push('');
    L.push(`// "${esc(dispBy.label || 'Display by')}" PRIMARY button → your own picker (swap the prompt for a menu), then switch the view with`);
    L.push(`// ${({ vizs: 'HostEvent.SetVisibleVizs (replaces the visible set — list the charts too)', tabs: 'HostEvent.SetActiveTab', param: 'HostEvent.UpdateParameters' })[m]}.`);
    L.push('const displayByOptions = {');
    dispBy.options.forEach(o => L.push(`  '${esc(o.label || o.value)}': '${esc(o.value)}',`));
    L.push('};');
    if (m === 'vizs') L.push(`const keepVisible = [${dispBy.keepVisible.map(v => `'${esc(v)}'`).join(', ')}]; // charts that stay on screen`);
    L.push('embed.on(EmbedEvent.CustomAction, (payload) => {');
    L.push(`  if (payload.id !== '${DISPLAY_BY_ACTION_ID}') return;`);
    L.push('  const choice = prompt(`Display by: ${Object.keys(displayByOptions).join(\' / \')}`); // swap for your own UI');
    L.push('  const value = displayByOptions[choice];');
    L.push('  if (!value) return;');
    if (m === 'vizs') L.push('  embed.trigger(HostEvent.SetVisibleVizs, [...keepVisible, value]);');
    else if (m === 'tabs') L.push('  embed.trigger(HostEvent.SetActiveTab, { tabId: value });');
    else L.push(`  embed.trigger(HostEvent.UpdateParameters, [{ name: '${esc(dispBy.paramName)}', value }]);`);
    L.push('});');
  }
  if (['liveboard', 'liveboard-custom', 'viz', 'ai-highlights'].includes(s.section)) {
    // Q2 — no server-side save webhook exists; this client event is the host's save signal.
    L.push('embed.on(EmbedEvent.Save, (payload) => {\n  console.log("Saved inside embed:", payload.data); // sync to your store here\n});');
  }
  if (plbOn) {
    const host = esc(s.host) || 'https://your-instance.thoughtspot.cloud';
    const tag = esc(s.personalLb?.tag || 'Personal');
    L.push('');
    L.push('// ── Personal liveboards — per-user editable copies (host-app UI, not an SDK feature) ─────────');
    L.push('// "Personalize" makes a full, user-owned CLONE of the standard board via metadata/copyobject');
    L.push('// (10.3.0.cl+), tags it `Personal` + `src:<sourceId>` so a user\'s copies can be re-discovered');
    L.push('// per board (the src: tag records WHICH board it came from — rename-proof), then swaps the embed');
    L.push('// to the chosen board id. Keep your app state on the STANDARD id so it\'s always tab #1.');
    L.push('// (For saved filter/sort VIEWS instead of editable copies, add Action.PersonalizedViewsDropdown');
    L.push('//  to visibleActions — no REST needed.) Declare `embed` with `let` so switchBoard() can reassign it.');
    L.push(`const HOST = '${host}';`);
    L.push('const REST = { \'Content-Type\': \'application/json\', Accept: \'application/json\' /*, Authorization: `Bearer ${token}` */ };');
    L.push('');
    L.push('async function createPersonalCopy(sourceId, title) {');
    L.push('  const res = await fetch(`${HOST}/api/rest/2.0/metadata/copyobject`, {');
    L.push('    method: \'POST\', headers: REST, credentials: \'include\',');
    L.push('    body: JSON.stringify({ identifier: sourceId, type: \'LIVEBOARD\', title }),');
    L.push('  });');
    L.push('  const { metadata_id } = await res.json();');
    L.push('  await fetch(`${HOST}/api/rest/2.0/tags/assign`, {');
    L.push('    method: \'POST\', headers: REST, credentials: \'include\',');
    L.push(`    body: JSON.stringify({ metadata: [{ identifier: metadata_id, type: 'LIVEBOARD' }], tag_identifiers: ['${tag}', \`src:\${sourceId}\`] }),`);
    L.push('  });');
    L.push('  switchBoard(metadata_id);');
    L.push('  embed.trigger(HostEvent.Edit); // open the fresh copy editable so the user can personalize it');
    L.push('  return metadata_id;');
    L.push('}');
    L.push('');
    L.push('// This user\'s copies OF THIS board — an exact, server-side query on the src:<sourceId> tag');
    L.push('// (owner scopes to the user; the src tag scopes to the board). No title matching, no client cache.');
    L.push('async function listCopiesForBoard(sourceId) {');
    L.push('  const me = await (await fetch(`${HOST}/api/rest/2.0/auth/session/user`, { headers: REST, credentials: \'include\' })).json();');
    L.push('  const res = await fetch(`${HOST}/api/rest/2.0/metadata/search`, {');
    L.push('    method: \'POST\', headers: REST, credentials: \'include\',');
    L.push('    body: JSON.stringify({ metadata: [{ type: \'LIVEBOARD\' }], created_by_user_identifiers: [me.id], tag_identifiers: [`src:${sourceId}`], record_size: -1 }),');
    L.push('  });');
    L.push('  return (await res.json()).map(m => ({ id: m.metadata_id, title: m.metadata_name }));');
    L.push('}');
    L.push('');
    L.push('function switchBoard(id) { // tab click: destroy + re-embed at the chosen board id');
    L.push('  embed.destroy();');
    L.push(`  embed = new ${embedCls}('#ts-embed-container', { frameParams: {}, liveboardV2: true, isLiveboardMasterpiecesEnabled: true, liveboardId: id });`);
    L.push('  embed.render();');
    L.push('}');
  }
  if (s.section === 'ai-highlights') {
    // AI Highlights nav option — pop the "how your top metrics changed" panel as soon as the board paints.
    L.push('// AI Highlights: open the insights panel once the Liveboard finishes rendering.');
    L.push('// Needs AI Highlights + KPI anomaly detection enabled on the instance; SDK 1.44+ / TS 10.15+.');
    L.push('embed.on(EmbedEvent.LiveboardRendered, () => {\n  embed.trigger(HostEvent.AIHighlights);\n});');
  }
  if (s.section === 'spotter-audience') L.push(...audienceCodeLines());
  if (s.section === 'spotter' && s.sampleQs?.cards) L.push(...sqCardsCodeLines(s));
  L.push(...errorHandlerLines(errorOptsCount(s) > 0));
  L.push('embed.render();');
  if (['liveboard', 'liveboard-custom', 'viz', 'ai-highlights'].includes(s.section)) {
    const eo = s.exportOpts || {};
    L.push('');
    L.push('// ── Custom export via the REST Report API ──────────────────────────────────────');
    if (eo.hideNativeDownload) L.push('// Native Download is hidden above; this is the only export path — full control of the output.');
    L.push('// Server-side this gives you every PDF knob the native modal does not expose individually');
    L.push('// (truncate_table:false = no column cutoff; page_size = page-break behaviour; orientation; etc.).');
    L.push('// truncate_table:true is only valid with visualization_identifiers — a whole-Liveboard export rejects it (HTTP 400).');
    L.push('// A whole-Liveboard export (no visualization_identifiers) also IGNORES truncate_table:false and may cut long tables.');
    const body = { metadata_identifier: s.liveboardId || '<liveboard-guid>', file_format: eo.format || 'PDF' };
    const scopedViz = exportVizIds(s, eo);
    const allViz = wholePdfAllRows(s, eo);
    if (scopedViz.length) body.visualization_identifiers = scopedViz;
    else if (allViz) body.visualization_identifiers = '__VIZ_IDS__';
    if ((eo.format || 'PDF') === 'PDF') {
      body.pdf_options = {
        page_size: eo.pageSize || 'CONTINUOUS',
        page_orientation: eo.orientation || 'LANDSCAPE',
        ...((scopedViz.length || allViz) ? { truncate_table: !!eo.truncateTable && scopedViz.length > 0 } : {}),  // false is honoured only with visualization_identifiers; true is a 400 without them
        include_cover_page: eo.includeCoverPage !== false,
        include_filter_page: eo.includeFilterPage !== false,
        include_page_number: eo.includePageNumber !== false,
        include_custom_logo: eo.includeCustomLogo !== false,
        ...(eo.footerText ? { page_footer_text: eo.footerText } : {}),
      };
    }
    if (allViz) {
      L.push('// Whole-Liveboard exports ignore truncate_table:false, so list every viz id (cheap metadata call, no queries run)');
      L.push('// and pass them as visualization_identifiers. Trade-off: one visualization per page.');
      L.push('async function listVizIds() {');
      L.push(`  const r = await fetch('${esc(s.host) || 'https://your-instance.thoughtspot.cloud'}/api/rest/2.0/metadata/search', {`);
      L.push("    method: 'POST',");
      L.push("    headers: { 'Content-Type': 'application/json' /*, Authorization: `Bearer ${token}` */ },");
      L.push(`    body: JSON.stringify({ metadata: [{ type: 'LIVEBOARD', identifier: '${esc(s.liveboardId || '<liveboard-guid>')}' }], include_visualization_headers: true, record_size: 1 }),`);
      L.push('  });');
      L.push("  return ((await r.json())[0]?.visualization_headers || []).filter(v => v.id && (v.name || '').trim()).map(v => v.id);");
      L.push('}');
    }
    L.push('async function exportLiveboard() {');
    if (allViz) L.push('  const vizIds = await listVizIds();');
    L.push(`  const res = await fetch('${esc(s.host) || 'https://your-instance.thoughtspot.cloud'}/api/rest/2.0/report/liveboard', {`);
    L.push("    method: 'POST',");
    L.push("    headers: { 'Content-Type': 'application/json', Accept: 'application/octet-stream' /*, Authorization: `Bearer ${token}` */ },");
    L.push(`    body: JSON.stringify(${JSON.stringify(body, null, 2).replace('"__VIZ_IDS__"', 'vizIds').split('\n').map((ln, i) => i === 0 ? ln : '    ' + ln).join('\n')}),`);
    L.push('  });');
    L.push('  const blob = await res.blob();');
    L.push('  const url = URL.createObjectURL(blob);');
    L.push(`  const a = Object.assign(document.createElement('a'), { href: url, download: 'liveboard.${(eo.format || 'pdf').toLowerCase()}' });`);
    L.push('  a.click(); URL.revokeObjectURL(url);');
    L.push('}');
    L.push('// Wire exportLiveboard() to your own button, or to a custom action via embed.on(EmbedEvent.CustomAction, …).');
    if (pickerMenu) {
      L.push('');
      L.push('// "Customize Export" — render your own dialog so the user picks options at export time, then');
      L.push('// merge their choices into the request body above and call exportLiveboard(). The options');
      L.push('// baked in above are just the defaults you seed the dialog with.');
      L.push('function openExportDialog() {');
      L.push('  // e.g. show a <dialog> with format + pdf_options controls, then on submit run exportLiveboard().');
      L.push('  exportLiveboard();');
      L.push('}');
    }
  }
  if (s.activeFilters.length && (s.activeFilterVia || 'runtime') === 'liveboard') {
    // Liveboard-filter mode: update the board's own (visible) filters via HostEvent.UpdateFilters.
    L.push(''); L.push('// Filters — update the VISIBLE Liveboard filter chips (HostEvent.UpdateFilters).');
    L.push('// Each column must already be a filter on the board; dates take YYYY-MM-DD + a `type`.');
    s.activeFilters.forEach(f => {
      const lf = activeFilterToLiveboardFilter(f);
      // Date epochs are numbers (unquoted); text/number values stay quoted strings.
      const vals = lf.values.map(v => typeof v === 'number' ? String(v) : `'${esc(v)}'`).join(', ');
      const typeStr = lf.type ? `, type: '${lf.type}'` : '';
      const note = lf.type ? `  // ${f.values.map(v => epochSecToISO(v) || v).join(' … ')} (local noon epoch → shows the picked day)` : '';
      L.push(`embed.trigger(HostEvent.UpdateFilters, { filter: { column: '${esc(lf.column)}', oper: '${esc(lf.oper)}', values: [${vals}]${typeStr} } });${note}`);
    });
  } else if (s.activeFilters.length) {
    L.push(''); L.push('// Runtime filters — applied live, no re-render:');
    L.push('// NOT a security boundary: these surface as editable URL params. For tenant isolation or');
    L.push('// per-user data, enforce server-side with RLS/ABAC (custom token + variable_values).');
    L.push('embed.trigger(HostEvent.UpdateRuntimeFilters, [');
    s.activeFilters.forEach(f => {
      // Date filters carry epoch-second values — annotate them with the human date so the copied code is readable.
      const isDate = f.dataType === 'date' && f.values.length;
      // Date epochs must be NUMBERS (unquoted); text/number values stay quoted strings.
      const vals = f.values.map(v => isDate ? String(Number(v)) : `'${esc(v)}'`).join(', ');
      const dateNote = isDate
        ? `  // ${f.values.map(v => epochSecToISO(v) || v).join(f.values.length === 2 ? ' … ' : '')} (UTC, epoch seconds)` : '';
      L.push(`  { columnName: '${esc(f.columnName)}', operator: RuntimeFilterOp.${f.opKey}, values: [${vals}] },${dateNote}`);
    });
    L.push(']);');
  }
  // Custom filter bar — record the value display order chosen in the playground.
  // Sorting is a host-app UI concern: the embed has no API to order a filter's values,
  // so this object just documents the order your own filter controls should render in.
  if (s.section === 'liveboard-custom' && cfbCols.length) {
    L.push(''); L.push('// Custom filter bar — value display order (host-app UI; the embed does not sort filter values):');
    L.push('const filterValueOrder = {');
    cfbCols.forEach(col => {
      const mode = cfbSort[col] || 'asc';
      const ordered = () => cfbSortValues(col, cfbValueCache[col] || []).map(v => `'${esc(v)}'`).join(', ');
      let entry;
      if (mode === 'custom') {
        entry = `{ sort: 'custom', values: [${ordered()}] }`;
      } else if (mode === 'metric') {
        const m = cfbMetric[col] || {};
        entry = `{ sort: 'metric', by: { column: '${esc(m.col || '')}', agg: '${m.agg || 'sum'}', dir: '${m.dir || 'desc'}' }, values: [${ordered()}] }`;
      } else {
        entry = `{ sort: '${mode}' }`;
      }
      L.push(`  '${esc(col)}': ${entry},`);
    });
    L.push('};');
  }
  if (hostHeaderOn(s)) {
    L.push(''); L.push('// Host header — your own title + tabs (the native tab bar is hidden by the rules_UNSTABLE rule in init()):');
    L.push("embed.on(EmbedEvent.LiveboardRendered, async () => {");
    L.push("  const { orderedTabIds, Tabs } = await embed.trigger(HostEvent.GetTabs);");
    L.push("  // Render one button per tab in orderedTabIds order; titleEl.textContent = your liveboard name.");
    L.push("  const tabEl = (id) => Tabs.find((t) => t.id === id); // { id, name, containerIds, ... }");
    L.push("  // On click:");
    L.push("  //   embed.trigger(HostEvent.SetActiveTab, { tabId: tabEl(orderedTabIds[0]).id });");
    L.push("});");
    if (hostActionsOn(s)) {
      L.push(''); L.push('// Host action buttons (there is no HostEvent for the Favorite star):');
      L.push("aiButton.onclick = () => embed.trigger(HostEvent.AIHighlights);");
      L.push("shareButton.onclick = () => embed.trigger(HostEvent.Share);");
      L.push("// \"...\" menu items, one trigger each: Edit, MakeACopy, DownloadAsPdf, Present, Schedule,");
      L.push("// SchedulesList, LiveboardInfo, ExportTML — e.g.");
      L.push("// The native PDF dialog takes no options from the SDK; its Liveboard layout always sends truncateTables:true — use the REST export above for control.");
      L.push("downloadPdfItem.onclick = () => embed.trigger(HostEvent.DownloadAsPdf);");
    }
  }
  if (cfbActiveFilters.length) {
    L.push(''); L.push('// Custom filter bar — selected values, applied live (ordered per filterValueOrder):');
    L.push('embed.trigger(HostEvent.UpdateRuntimeFilters, [');
    cfbActiveFilters.forEach(([col, vals]) => {
      const f = cfbRuntimeFilter(col, cfbSortValues(col, vals));
      // Date epochs must be NUMBERS (unquoted); text/number values stay quoted strings. The helper
      // returns all-numbers (a plain date column) or all-strings — never a mix.
      const lit = f.values.map(v => typeof v === 'number' ? String(v) : `'${esc(v)}'`).join(', ');
      const note = typeof f.values[0] === 'number' ? `  // ${f.values.map(epochSecToISO).join(', ')} (UTC, epoch seconds)` : '';
      L.push(`  { columnName: '${esc(f.columnName)}', operator: RuntimeFilterOp.IN, values: [${lit}] },${note}`);
    });
    L.push(']);');
  }
  return L.join('\n');
}
function refreshCode() {
  const pre = $('#code-view');
  if (pre) pre.replaceChildren(highlightJs(generateCode()));
}

/**
 * Colour generated JS for the code view. A small sequential scanner, not a parser: comments,
 * strings (incl. template literals), regex literals, keywords and numbers become spans. It
 * builds nodes with textContent only — the code embeds TS/shared-link values, so never
 * innerHTML — and the pre's textContent stays byte-identical to the generated code.
 */
const JS_KEYWORDS = new Set(('const let var function async await return if else for of in new import from '
  + 'export default true false null undefined try catch finally throw while do break continue typeof '
  + 'instanceof class extends this switch case').split(' '));
function highlightJs(code) {
  const frag = document.createDocumentFragment();
  let plain = '';
  const flush = () => { if (plain) { frag.appendChild(document.createTextNode(plain)); plain = ''; } };
  const tok = (cls, text) => {
    flush();
    const sp = document.createElement('span'); sp.className = cls; sp.textContent = text;
    frag.appendChild(sp);
  };
  // A '/' starts a regex (not division) when the previous significant char can't end an operand.
  let prevSig = '';
  let i = 0;
  const n = code.length;
  while (i < n) {
    const c = code[i], d = code[i + 1];
    if (c === '/' && d === '/') {
      let j = code.indexOf('\n', i); if (j < 0) j = n;
      const text = code.slice(i, j);
      tok(/^\/\/ ──/.test(text) ? 'tk-com tk-hdr' : 'tk-com', text); i = j; continue;
    }
    if (c === '/' && d === '*') {
      let j = code.indexOf('*/', i + 2); j = j < 0 ? n : j + 2;
      tok('tk-com', code.slice(i, j)); i = j; continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < n && code[j] !== c) { if (code[j] === '\\') j++; else if (c !== '`' && code[j] === '\n') break; j++; }
      j = Math.min(j + 1, n);
      tok('tk-str', code.slice(i, j)); i = j; prevSig = c; continue;
    }
    if (c === '/' && (prevSig === '' || '(,=:[!&|?{};+-*%<>~^'.includes(prevSig))) {
      let j = i + 1, inClass = false;
      while (j < n && code[j] !== '\n') {
        if (code[j] === '\\') { j += 2; continue; }
        if (code[j] === '[') inClass = true; else if (code[j] === ']') inClass = false;
        else if (code[j] === '/' && !inClass) break;
        j++;
      }
      if (code[j] === '/') {
        j++; while (j < n && /[a-z]/i.test(code[j])) j++;
        tok('tk-re', code.slice(i, j)); i = j; prevSig = '/'; continue;
      }
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1; while (j < n && /[\w$]/.test(code[j])) j++;
      const w = code.slice(i, j);
      // `return /re/` and `typeof x` — a keyword leaves the next '/' in regex position.
      if (JS_KEYWORDS.has(w) && code[i - 1] !== '.') { tok('tk-kw', w); prevSig = w === 'return' || w === 'typeof' ? '(' : 'k'; }
      else { plain += w; prevSig = 'a'; }
      i = j; continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1; while (j < n && /[\w.]/.test(code[j])) j++;
      tok('tk-num', code.slice(i, j)); i = j; prevSig = '0'; continue;
    }
    plain += c;
    if (!/\s/.test(c)) prevSig = c;
    i++;
  }
  flush();
  return frag;
}

// Code text size + expanded panel: per-viewer reading conveniences, not shareable state, so they
// live in localStorage (wrapped — storage can be blocked) rather than state.js.
const CODE_FS_MIN = 10, CODE_FS_MAX = 20;
function readPref(key, fallback) { try { return localStorage.getItem(key) ?? fallback; } catch (_) { return fallback; } }
function writePref(key, val) { try { localStorage.setItem(key, String(val)); } catch (_) { /* blocked — fine */ } }
function applyCodeFontSize(px) {
  const size = Math.min(CODE_FS_MAX, Math.max(CODE_FS_MIN, Number(px) || 12));
  $('#code-view')?.style.setProperty('--code-fs', `${size}px`);
  $('#code-smaller').disabled = size <= CODE_FS_MIN;
  $('#code-bigger').disabled = size >= CODE_FS_MAX;
  writePref('pg.codeFontSize', size);
  return size;
}
function setBottomExpanded(on) {
  $('#bottom').dataset.expanded = String(on);
  const b = $('#bp-expand');
  b.setAttribute('aria-pressed', String(on));
  b.textContent = on ? '✕ Exit full screen' : '⛶ Full screen';
  b.title = on ? 'Back to the normal panel (Esc)' : 'Full screen (Esc to exit)';
  // Not persisted: reopening the app straight into a full-screen panel would hide the embed.
}

// Generated REST snippet for the headless AI Insights section (no Visual Embed SDK).
// Spotter Chat (MCP). The server owns the MCP connection and the bearer token; the browser
// only speaks to your own SSE endpoint, and renders answers the way js/spotter-mcp.js does —
// marker iframes swapped by the SDK's startAutoMCPFrameRenderer(). Two halves, both runnable.
function spotterMcpCode(s) {
  const esc = str => String(str).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n');
  const src = s.worksheetId
    ? `'${esc(s.worksheetId)}'`
    : "undefined /* no data source pinned — Spotter picks one per question */";
  // Mirror the LIVE inspector settings, so copied code reproduces this exact setup.
  const ctx = mcpPrefs.systemContext.trim();
  const sendArgs = ctx
    ? `{ analytical_session_id, message: 'What drove revenue last quarter?',\n  additional_context: '${esc(ctx)}' /* System context — resent on EVERY turn */ }`
    : "{ analytical_session_id, message: 'What drove revenue last quarter?' }";
  const bodyLines = ['question, sessionId, tsHost, // sessionId keeps the conversation going'];
  if (ctx) bodyLines.push(`systemContext: '${esc(ctx)}', // persona → send_session_message additional_context`);
  if (mcpPrefs.labels) bodyLines.push(`labels: ${JSON.stringify(mcpPrefs.labels)}, // vendor-term relabeling, merged over labels.json`);
  if (!mcpPrefs.streamChunks) bodyLines.push('streamChunks: false, // whole messages instead of token chunks');
  if (mcpPrefs.pollIntervalMs !== 600) bodyLines.push(`pollIntervalMs: ${mcpPrefs.pollIntervalMs},`);
  const body = bodyLines.length === 1
    ? '{ question, sessionId, tsHost /* sessionId keeps the conversation going */ }'
    : `{\n    ${bodyLines.join('\n    ')}\n  }`;
  return [
    '// ── SERVER (Node, ESM) — the MCP session flow ───────────────────────────────',
    "// npm i @modelcontextprotocol/sdk",
    "import { Client } from '@modelcontextprotocol/sdk/client/index.js';",
    "import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';",
    '',
    '// `latest` always serves the newest toolset (Spotter 3 session tools + preview tools). To freeze it,',
    '// pin a date instead — but dates before 2026-05-01 connect fine and SILENTLY serve the legacy',
    '// toolset (ping, createLiveboard, getAnswer, …).',
    "const MCP_URL = 'https://agent.thoughtspot.app/token/mcp?api-version=latest';",
    `const TS_HOST = '${esc((s.host || '').replace(/^https?:\/\//i, '').replace(/\/.*$/, ''))}'; // bare hostname`,
    `const DATA_SOURCE = ${src};`,
    '',
    'const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {',
    '  requestInit: {',
    '    headers: {',
    '      Authorization: `Bearer ${token}`, // the CALLER\'S token — forwarded, never minted here',
    "      'x-ts-host': TS_HOST,",
    '    },',
    '  },',
    '});',
    "const client = new Client({ name: 'my-app', version: '1.0.0' }, { capabilities: {} });",
    'await client.connect(transport);',
    '',
    'const call = async (name, args) => {',
    '  const res = await client.callTool({ name, arguments: args });',
    "  const text = (res.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('');",
    '  if (res.isError) throw new Error(`${name} failed: ${text}`);',
    '  return text ? JSON.parse(text) : {};',
    '};',
    '',
    '// 1) One analytical session per conversation — reuse its id for every follow-up.',
    "const { analytical_session_id } = await call('create_analysis_session',",
    '  DATA_SOURCE ? { data_source_id: DATA_SOURCE } : {});',
    '',
    '// 2) Send the question…',
    `await call('send_session_message', ${sendArgs});`,
    '',
    '// 3) …then poll for updates until is_done. Updates are text_chunk | text | answer.',
    '// An is_done can land before the agent has produced anything — re-check before believing it.',
    'let seen = 0, emptyDone = 0;',
    'for (;;) {',
    "  const { session_updates = [], is_done } = await call('get_session_updates', { analytical_session_id });",
    '  seen += session_updates.length;',
    '  for (const u of session_updates) {',
    "    if (u.type === 'answer') console.log(u.answer_id, u.iframe_url); // relay as-is; the browser renders it",
    "    else console.log(u.text ?? u.content);                           // stream to the client",
    '  }',
    '  if (is_done && (seen > 0 || emptyDone++ >= 3)) break;',
    `  await new Promise(r => setTimeout(r, ${mcpPrefs.pollIntervalMs}));`,
    '}',
    '',
    '// ── BROWSER — consume your SSE relay ────────────────────────────────────────',
    "import { init, AuthType, Action, startAutoMCPFrameRenderer } from '@thoughtspot/visual-embed-sdk';",
    '',
    `init({\n${sdkInitAuthLines(s, esc).join('\n')}\n});`,
    '// An answer\'s iframe_url carries the MCP `tsmcp=true` marker — it is NOT a usable embed URL;',
    '// as a raw src it renders blank/unauthenticated. The auto-renderer watches the DOM and swaps',
    '// each NEW marker <iframe> for an authenticated embed (setting .src on an existing one won\'t).',
    ...(mcpPrefs.hideTokens ? [
      "startAutoMCPFrameRenderer({",
      "  frameParams: { width: '100%', height: '600px' },",
      "  hiddenActions: [Action.Save],          // remove Save from the answer's ⋯ menu",
      "  disabledActions: [Action.Download],    // grey out Download",
      "  disabledActionReason: 'Download is disabled in this chat',",
      "  // Hide the answer's search-token chips. rules_UNSTABLE: the selector may change across releases.",
      "  customizations: { style: { customCSS: { rules_UNSTABLE: {",
      "    '[data-testid=\"answer-sage-tokens\"]': { display: 'none !important' },",
      "  } } } },",
      "});",
    ] : [
      "startAutoMCPFrameRenderer({",
      "  frameParams: { width: '100%', height: '600px' },",
      "  hiddenActions: [Action.Save],          // remove Save from the answer's ⋯ menu",
      "  disabledActions: [Action.Download],    // grey out Download",
      "  disabledActionReason: 'Download is disabled in this chat',",
      "});",
    ]),
    '',
    "const chat = document.getElementById('chat');",
    "const bubble = chat.appendChild(document.createElement('p'));",
    'const slots = new Map(); // answer_id -> container; each answer arrives twice (preview, then final)',
    'let sessionId;           // send it back with the next question to keep the conversation',
    '',
    '// Your own bearer goes with every turn: trusted auth gives you one, or read the token behind',
    '// a cookie session with GET /api/rest/2.0/auth/session/token (9.4.0.cl+). The relay never mints.',
    "const resp = await fetch('/api/spotter-mcp/chat', {",
    "  method: 'POST',",
    "  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${myToken}` },",
    `  body: JSON.stringify(${body}),`,
    '});',
    '',
    'const reader = resp.body.getReader();',
    'const decoder = new TextDecoder();',
    "let buf = '';",
    'for (;;) {',
    '  const { value, done } = await reader.read();',
    '  if (done) break;',
    '  buf += decoder.decode(value, { stream: true });',
    '  let i;',
    "  while ((i = buf.indexOf('\\n\\n')) !== -1) {",
    '    const frame = buf.slice(0, i); buf = buf.slice(i + 2);',
    "    for (const line of frame.split('\\n')) {",
    "      if (!line.startsWith('data:')) continue;",
    '      const evt = JSON.parse(line.slice(5).trim());',
    "      if (evt.type === 'session') sessionId = evt.sessionId;",
    "      if (evt.type === 'text')    bubble.textContent += evt.text; // never innerHTML",
    "      if (evt.type === 'answer' && /^https?:\\/\\//i.test(evt.iframe_url)) {",
    '        let slot = slots.get(evt.answer_id);',
    "        if (!slot) slots.set(evt.answer_id, slot = chat.appendChild(document.createElement('div')));",
    '        if (slot.dataset.src === evt.iframe_url) continue; // same final URL — keep the live embed',
    '        slot.dataset.src = evt.iframe_url;',
    "        const iframe = document.createElement('iframe'); // always a FRESH marker frame",
    '        iframe.src = evt.iframe_url;',
    '        slot.replaceChildren(iframe); // the renderer already swapped the old frame — replace via the slot',
    '      }',
    '    }',
    '  }',
    '}',
  ].join('\n');
}

// Read-only + Edit Columns snippet body (after init()). The query split + token builder are emitted from
// their LIVE source (Function.prototype.toString, the S46 pattern), so the snippet runs exactly what
// the playground runs. Host-free: with nothing read yet it emits placeholders and still parses.
function customColumnsLines(s, esc) {
  const wanted = GUID_RE.test(s.vizId || '') ? s.vizId : '';
  return [
    '// Read-only + Edit Columns: open straight on a Liveboard table tile as a native "Table view" (no Liveboard',
    '// is rendered). Its one "Edit Columns" button lets each user hide / show / reorder columns; the choice is',
    '// stored in YOUR database and applied the next time that user opens the table. The tile inside the',
    '// Liveboard keeps its original columns (ThoughtSpot cannot vary a Liveboard tile per user) and Liveboard',
    '// filters do not carry over. The allowlist is UI, not a security boundary.',
    '// Read the Liveboard TML once (server-side, or at build time):',
    `//   POST /api/rest/2.0/metadata/tml/export { metadata: [{ identifier: '${esc(s.liveboardId || '<liveboard-guid>')}', type: 'LIVEBOARD' }], export_fqn: true, edoc_format: 'JSON' }`,
    "//   table tiles = visualizations whose answer.display_mode === 'TABLE_MODE' → viz_guid",
    '//   per tile: query = answer.search_query, modelId = answer.tables[0].fqn, name = answer.name',
    '// Column kinds: POST /api/rest/2.0/metadata/search { metadata: [{ identifier: modelId, type: \'LOGICAL_TABLE\' }], include_details: true }',
    '//   measures = lower-cased names of metadata_detail.columns with type MEASURE (aggregated tokens count too)',
    `const LIVEBOARD_ID = '${esc(s.liveboardId || '<liveboard-guid>')}';`,
    `const WANTED_VIZ_ID = '${esc(wanted)}'; // the table tile to show; '' or unknown = the first table tile`,
    "const USER_ID = '<signed-in ThoughtSpot user GUID>'; // e.g. GET /api/rest/2.0/auth/session/user",
    `const COLS_ACTION = '${COLS_ACTION_ID}';`,
    '',
    '// Split a tile query into columns (hide/reorder) and clauses kept verbatim (filters, sort, top-N).',
    String(splitTileQuery),
    String(orderColumns),
    String(tileTokenString),
    '',
    '// Your backend, keyed by the signed-in ThoughtSpot user. GET returns null when the user never chose.',
    'const prefsUrl = (userId, vizId) => `/api/column-prefs?user=${encodeURIComponent(userId)}&viz=${encodeURIComponent(vizId)}`;',
    'async function loadPrefs(userId, vizId) {',
    '  const r = await fetch(prefsUrl(userId, vizId));',
    '  return r.ok ? r.json() : null;',
    '}',
    'async function savePrefs(userId, vizId, prefs) {',
    "  await fetch(prefsUrl(userId, vizId), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(prefs) });",
    '}',
    '// Your backend or the TML read above → [{ vizId, name, modelId, query, measures: Set<string> }], table tiles in Liveboard order.',
    'async function loadTableTiles(liveboardId) { throw new Error("implement: read the table tiles from the Liveboard TML"); }',
    '// Build your own dialog: list split.columns ({ key, label }) as checkboxes plus an ordered list,',
    '// and resolve with { hidden: [keys], order: [keys] } (or null on Cancel).',
    'async function openColumnsDialog(columns, prefs) { return null; }',
    '',
    'let embed = null;',
    '',
    '// The Table view: one tile as a native table, columns per this user (all columns when nothing is saved).',
    'async function renderTable(tile) {',
    '  const split = splitTileQuery(tile.query);',
    '  const prefs = (await loadPrefs(USER_ID, tile.vizId)) || { hidden: [], order: [] };',
    '  if (embed) embed.destroy(); // always destroy before re-render',
    "  embed = new SearchEmbed('#ts-embed-container', {",
    '    frameParams: {},',
    '    dataSources: [tile.modelId],',
    '    searchOptions: { searchTokenString: tileTokenString(split, tile.measures, prefs), executeSearch: true },',
    '    hideSearchBar: true,',
    '    hideDataSources: true,',
    '    forceTable: true,',
    '    visibleActions: [COLS_ACTION], // allowlist: only the Edit Columns button shows',
    '    customActions: [',
    '      { id: COLS_ACTION, name: \'Edit Columns\', position: CustomActionsPosition.PRIMARY, target: CustomActionTarget.ANSWER },',
    '    ],',
    '  });',
    '  embed.on(EmbedEvent.CustomAction, async (e) => {',
    '    if ((e.data?.id ?? e.id) !== COLS_ACTION) return;',
    '    const next = await openColumnsDialog(split.columns, prefs);',
    '    if (!next) return;',
    '    await savePrefs(USER_ID, tile.vizId, next);',
    '    renderTable(tile); // re-render with the new columns',
    '  });',
    '  embed.render();',
    '}',
    '',
    'async function main() {',
    '  const tiles = await loadTableTiles(LIVEBOARD_ID);',
    '  const tile = tiles.find((t) => t.vizId === WANTED_VIZ_ID) || tiles[0];',
    '  if (!tile) { document.querySelector(\'#ts-embed-container\').textContent = \'This Liveboard has no table tiles\'; return; }',
    '  renderTable(tile);',
    '}',
    'main();',
  ];
}

// Personal copy snippet body (after init()): find-or-create one copy per user, then embed it restrictively.
function personalCopyLines(s, esc) {
  const src = esc(s.liveboardId || '<liveboard-guid>');
  return [
    '// Personal copy: each user gets their own copy of the source Liveboard, embedded with ONLY Edit and Save,',
    '// so they change the table\'s columns natively. Needs create/edit rights; one object per user; source',
    '// changes do not reach existing copies; copies are private to the author (admins can see them). The',
    '// allowlist is UI, not a security boundary. Prefer the read-only Edit Columns option when you can.',
    `const SOURCE_ID = '${src}';`,
    "const COPY_TAG = 'pcopy:' + SOURCE_ID; // marks which Liveboard a copy came from",
    '',
    '// REST with the signed-in session (add an Authorization bearer header for cookieless trusted auth).',
    'async function rest(path, body) {',
    `  const r = await fetch('${esc(s.host) || 'https://your-instance.thoughtspot.cloud'}/api/rest/2.0' + path, {`,
    "    method: body ? 'POST' : 'GET', credentials: 'include',",
    "    headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),",
    '  });',
    '  if (!r.ok) throw new Error(path + \' → HTTP \' + r.status);',
    '  return r.status === 204 ? null : r.json();',
    '}',
    '',
    '// The search (tag + author) is the source of truth; never trust a cached GUID on its own.',
    'async function findCopy(user) {',
    "  const found = await rest('/metadata/search', {",
    "    metadata: [{ type: 'LIVEBOARD' }], tag_identifiers: [COPY_TAG],",
    '    created_by_user_identifiers: [user.id], record_size: -1, // tags are tenant-wide: ALWAYS filter by author',
    '  });',
    '  return found.map((m) => m.metadata_id).sort()[0] || null; // lowest GUID wins if a race made two',
    '}',
    'async function createCopy(user, sourceName) {',
    "  const { metadata_id } = await rest('/metadata/copyobject', {",
    "    identifier: SOURCE_ID, type: 'LIVEBOARD', title: sourceName + ' — ' + user.name + ' (personal copy)',",
    '  });',
    "  await rest('/tags/create', { name: COPY_TAG }).catch(() => {}); // already exists is fine",
    "  await rest('/tags/assign', { metadata: [{ identifier: metadata_id, type: 'LIVEBOARD' }], tag_identifiers: [COPY_TAG] });",
    '  return metadata_id;',
    '}',
    '// Reset to original: delete, then find-or-create again.',
    'async function resetCopy(copyId) {',
    "  await rest('/metadata/delete', { metadata: [{ identifier: copyId, type: 'LIVEBOARD' }] });",
    '}',
    '',
    'let embed = null;',
    'async function showMyCopy(sourceName) {',
    "  const user = await rest('/auth/session/user'); // { id, name, … }",
    '  const copyId = (await findCopy(user)) || (await createCopy(user, sourceName));',
    '  if (embed) embed.destroy(); // always destroy before re-render',
    "  embed = new LiveboardEmbed('#ts-embed-container', {",
    '    frameParams: {},',
    '    liveboardV2: true,',
    '    liveboardId: copyId,',
    '    hideLiveboardHeader: true,',
    '    visibleActions: [Action.Edit, Action.Save], // allowlist: nothing else shows',
    '  });',
    '  embed.on(EmbedEvent.Alert, (e) => console.log(\'Alert\', e.data)); // "Changes saved" arrives here',
    '  embed.render();',
    '}',
    '',
    "showMyCopy('Your Liveboard');",
  ];
}

function aiInsightsCode(s) {
  const esc = str => String(str || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const host = esc(s.host) || 'https://your-instance.thoughtspot.cloud';
  const ws = esc(s.worksheetId) || 'your-worksheet-or-model-guid';
  return [
    '// Headless AI insights — ThoughtSpot Spotter REST API (no Visual Embed SDK).',
    '// Requires Spotter enabled on the cluster + the CAN_USE_SPOTTER privilege (Beta endpoints).',
    '// Auth: a browser session cookie (credentials: include) OR a bearer token.',
    '',
    `const HOST = '${host}';`,
    `const DATA_SOURCE = '${ws}'; // Worksheet / Model GUID — the metadata_identifier`,
    '',
    'const headers = {',
    "  'Content-Type': 'application/json',",
    "  Accept: 'application/json',",
    '  // Authorization: `Bearer ${token}`, // add for cookieless trusted auth',
    '};',
    '',
    '// 1) Suggest analytical questions for this data source.',
    'async function suggestInsights(prompt = "What are the most important insights in this data?") {',
    '  const resp = await fetch(`${HOST}/api/rest/2.0/ai/relevant-questions/`, {',
    "    method: 'POST', credentials: 'include', headers,",
    '    body: JSON.stringify({',
    '      query: prompt,',
    '      metadata_context: { data_source_identifiers: [DATA_SOURCE] },',
    `      limit_relevant_questions: ${aiLimit},`,
    '    }),',
    '  });',
    '  const { relevant_questions = [] } = await resp.json();',
    '  return relevant_questions; // [{ query, data_source_identifier, data_source_name }]',
    '}',
    '',
    '// 2) Generate a single AI answer for a natural-language question.',
    'async function answer(query) {',
    '  const resp = await fetch(`${HOST}/api/rest/2.0/ai/answer/create`, {',
    "    method: 'POST', credentials: 'include', headers,",
    '    body: JSON.stringify({ query, metadata_identifier: DATA_SOURCE }),',
    '  });',
    '  return resp.json(); // { visualization_type, tokens, display_tokens, ... }',
    '}',
    '',
    "// 3) Materialize the answer's tokens into actual data rows to render inline.",
    'async function data(queryString) {',
    '  const resp = await fetch(`${HOST}/api/rest/2.0/searchdata`, {',
    "    method: 'POST', credentials: 'include', headers,",
    '    body: JSON.stringify({ query_string: queryString, logical_table_identifier: DATA_SOURCE, record_size: 10 }),',
    '  });',
    '  const { contents = [] } = await resp.json();',
    '  return contents[0]; // { column_names, data_rows, available_data_row_count }',
    '}',
    '',
    '// Auto-generate: for each suggested question, answer it and pull its rows for your own table.',
    'const questions = await suggestInsights();',
    'for (const q of questions) {',
    '  const a = await answer(q.query);',
    '  const rows = await data(a.tokens || a.display_tokens);',
    '  console.log(q.query, rows);',
    '}',
  ].join('\n');
}

// ═══ SDK LIFECYCLE — live flow diagram (host ↔ iframe ↔ TS server) ════════════
// Narrates what the Visual Embed SDK does internally as the real EmbedEvents fire.
// Steps light up: pending → active (pulsing) → done (green). Driven from logEvent().

// Which EmbedEvent completes which step. (Data/Load both land on the 'load' step.)
const FLOW_EVENT_STEP = {
  AuthInit: 'auth',
  EmbedListenerReady: 'bridge',
  Load: 'load',
  Data: 'load',
  LiveboardRendered: 'rendered',
};

function flowSteps(section) {
  // Headless AI Insights is REST, not an iframe — show the request sequence instead of the
  // postMessage handshake. These steps are descriptive (no EmbedEvents drive them).
  // Spotter MCP chat is an MCP session over SSE — no iframe handshake either, so narrate
  // the tool sequence the relay actually walks.
  if (section === 'spotter-chat') {
    return [
      { key: 'init',    lane: 'host',   title: 'SDK init + frame renderer',
        evt: 'init({…}) → startAutoMCPFrameRenderer()',
        desc: 'Once, on connect: host + auth, then a DOM watcher that turns MCP answer iframes into authenticated embeds.' },
      { key: 'ask',     lane: 'host',   title: 'Ask a question', evt: 'POST /api/spotter-mcp/chat',
        desc: 'Your chat UI posts the question; the server holds the token, the browser never sees it.' },
      { key: 'session', lane: 'server', title: 'Open a session', evt: 'create_analysis_session',
        desc: 'One analytical session per conversation, optionally pinned to a data source.' },
      { key: 'send',    lane: 'server', title: 'Send the message', evt: 'send_session_message',
        desc: 'The question goes to Spotter 3 over MCP (Streamable HTTP).' },
      { key: 'poll',    lane: 'server', title: 'Stream updates', evt: 'get_session_updates → SSE',
        desc: 'Polled until is_done; text_chunk / text / answer updates relay out as SSE events.' },
      { key: 'render',  lane: 'iframe', title: 'Render chat + charts', evt: 'marker <iframe> → embed',
        desc: 'Prose is relabelled by the customization layer. Each answer\'s iframe_url (tsmcp=true marker) goes in a FRESH <iframe>; startAutoMCPFrameRenderer swaps it for an authenticated embed — as a raw src it renders blank.' },
    ];
  }
  if (section === 'ai-insights') {
    return [
      { key: 'pick',    lane: 'host',   title: 'Pick a data source', evt: 'Worksheet / Model GUID',
        desc: 'The metadata_identifier every AI call runs against.' },
      { key: 'suggest', lane: 'server', title: 'Suggest questions', evt: 'POST /api/rest/2.0/ai/relevant-questions/',
        desc: 'Spotter proposes analytical sub-questions for the data source.' },
      { key: 'answer',  lane: 'server', title: 'Generate answer', evt: 'POST /api/rest/2.0/ai/answer/create',
        desc: 'A single AI answer (search tokens + viz type) — no conversation session.' },
      { key: 'render',  lane: 'host',   title: 'Render your panel', evt: 'custom DOM',
        desc: 'You render the cards yourself — no embed iframe involved.' },
    ];
  }
  // A standalone saved Answer renders via SearchEmbed (fires Load, not LiveboardRendered),
  // so reflect the real class and skip the liveboard-only "rendered" step for it.
  const isAnswer = section === 'viz' && getState().answerId;
  const cls = isAnswer ? 'SearchEmbed' : (META[section]?.cls || 'Embed');
  const isLb = ['liveboard', 'liveboard-custom', 'viz', 'ai-highlights'].includes(section) && !isAnswer;
  const steps = [
    { key: 'init',   lane: 'host',   title: 'SDK initialised',
      evt: 'init({ thoughtSpotHost, authType })',
      desc: 'Host + auth mode stored once. Nothing renders yet.' },
    { key: 'embed',  lane: 'host',   title: `${cls} created → render()`,
      evt: `new ${cls}('#ts-embed-container', {…}).render()`,
      desc: 'An iframe is injected, with your options encoded in.' },
    { key: 'auth',   lane: 'server', title: 'Authentication verified',
      evt: 'EmbedEvent.AuthInit',
      desc: 'TS validates the session — SSO cookie or trusted token.' },
    { key: 'bridge', lane: 'iframe', title: 'postMessage bridge open',
      evt: 'EmbedEvent.EmbedListenerReady',
      desc: 'Channel live: HostEvents in, EmbedEvents out.' },
    { key: 'load',   lane: 'server', title: 'Definition fetched & queried',
      evt: 'EmbedEvent.Load / Data',
      desc: 'TS loads the object and runs each query server-side.' },
  ];
  if (isLb) steps.push({ key: 'rendered', lane: 'host', title: 'Liveboard rendered',
    evt: 'EmbedEvent.LiveboardRendered',
    desc: 'Tiles painted; overlay clears and pending filters apply.' });
  return steps;
}

const LANE_LABEL = { host: 'Your page', iframe: 'SDK iframe', server: 'TS server' };

// Friendly, user-facing captions for the loading-overlay progress checklist (keyed by step.key).
// Falls back to the technical step.title if a key isn't listed.
const LOADING_STEP_LABEL = {
  init: 'Initializing SDK', embed: 'Creating embed', auth: 'Authenticating session',
  bridge: 'Opening connection', load: 'Fetching data & running queries', rendered: 'Rendering tiles',
  pick: 'Selecting data source', suggest: 'Suggesting questions', answer: 'Generating answer', render: 'Rendering panel',
};

// Paint the live lifecycle checklist on the loading overlay (✓ done · ◌ active · ○ pending · ✕ failed)
// so a slow liveboard switch visibly shows progress instead of a bare spinner. Reads the same flow
// state renderFlow() uses; called from renderFlow() so it stays in sync as EmbedEvents arrive.
function renderLoadingProgress() {
  const root = document.getElementById('loading-steps');
  if (!root) return;
  root.innerHTML = '';
  if (!flowCurrent.length) return;
  flowCurrent.forEach((step, i) => {
    const failed = i === flowFailed;
    const done = flowFailed < 0 && i <= flowReached;
    const active = flowFailed < 0 && i === flowActive;
    const row = el('div', 'lp-step' + (done ? ' lp-done' : '') + (active ? ' lp-active' : '') + (failed ? ' lp-failed' : ''));
    row.appendChild(el('span', 'lp-mark', failed ? '✕' : done ? '✓' : active ? '' : '○'));
    const label = LOADING_STEP_LABEL[step.key] || step.title;
    row.appendChild(el('span', 'lp-label', active ? `${label}…` : label));
    root.appendChild(row);
  });
}

// Runtime flow state.
let flowCurrent = [];   // the step objects for the active section
let flowReached = -1;   // furthest done index
let flowActive = -1;    // currently-active (pulsing) index
let flowFailed = -1;    // failed index, or -1

function flowReset(section) {
  flowCurrent = flowSteps(section);
  flowReached = -1; flowActive = -1; flowFailed = -1;
  renderFlow();
}
function flowStart() {
  // init() + embed/render() are host-side and have already happened by now.
  flowReached = 1; flowActive = 2; flowFailed = -1;
  renderFlow();
}
function flowMark(type) {
  if (!flowCurrent.length) return;
  if (type === 'NoCookieAccess') { flowFailAt('auth'); return; }
  if (type === 'Error')         { flowFailAt(flowCurrent[flowActive]?.key); return; }
  const key = FLOW_EVENT_STEP[type];
  if (!key) return;
  const idx = flowCurrent.findIndex(s => s.key === key);
  if (idx < 0 || idx <= flowReached) return;
  flowReached = idx;
  flowActive = idx + 1 < flowCurrent.length ? idx + 1 : -1; // -1 → all done
  renderFlow();
}
/**
 * Spotter MCP chat lifecycle marks. The chat has no EmbedEvents, so the panel's
 * log lines drive the flow instead: each question restarts the sequence ("ask" is
 * done the moment the POST goes out) and later marks pull the progress forward.
 */
function mcpFlowRestart() {
  if (!flowCurrent.length) return;
  // SDK init ran on connect and the POST just went out — everything through "ask" is done.
  flowReached = Math.max(0, flowCurrent.findIndex(st => st.key === 'ask'));
  flowActive = flowReached + 1 < flowCurrent.length ? flowReached + 1 : -1;
  flowFailed = -1;
  renderFlow();
}
function mcpFlowMark(key) {
  const idx = flowCurrent.findIndex(st => st.key === key);
  if (idx < 0 || idx <= flowReached) return;
  flowReached = idx;
  flowActive = idx + 1 < flowCurrent.length ? idx + 1 : -1;
  renderFlow();
}

function flowFailAt(key) {
  const idx = flowCurrent.findIndex(s => s.key === key);
  if (idx < 0) return;
  flowFailed = idx; flowActive = -1;
  renderFlow();
}

function renderFlow() {
  renderLoadingProgress(); // keep the loading-overlay checklist in lockstep with the lifecycle
  const root = $('#flow-diagram');
  if (!root) return;
  if (!flowCurrent.length) {
    root.innerHTML = '<div class="log-empty">Render an embed to watch the SDK lifecycle.</div>';
    return;
  }
  // Lane legend
  const lanes = el('div', 'flow-lanes');
  ['host', 'iframe', 'server'].forEach(l => {
    const lane = el('div', 'flow-lane', LANE_LABEL[l]);
    lane.dataset.lane = l;
    lanes.appendChild(lane);
  });
  // Steps
  const list = el('div', 'flow-steps');
  flowCurrent.forEach((step, i) => {
    let cls = 'flow-step';
    if (i === flowFailed) cls += ' failed';
    else if (i <= flowReached) cls += ' done';
    else if (i === flowActive) cls += ' active';
    else cls += ' fs-pending';
    const row = el('div', cls);
    const dotChar = i === flowFailed ? '✕' : i <= flowReached ? '✓' : String(i + 1);
    const dot = el('div', 'fs-dot', dotChar);
    const lane = el('div', 'fs-lane', LANE_LABEL[step.lane]);
    lane.dataset.lane = step.lane;
    // Build with textContent so any literal "<…>" in evt/desc renders as text, never HTML
    // (a raw "<iframe>" in a description string was rendering as an empty iframe box).
    const body = el('div', 'fs-body');
    const title = el('div', 'fs-title');
    title.textContent = step.title + ' ';
    const evt = el('span', 'fs-evt'); evt.textContent = step.evt; title.appendChild(evt);
    const desc = el('div', 'fs-desc'); desc.textContent = step.desc;
    body.append(title, desc);
    row.append(dot, lane, body);
    list.appendChild(row);
  });
  const foot = el('div', 'flow-foot',
    'Steps 1–2 run in <strong>your page</strong> (embed.js). Steps 3+ happen <strong>inside the ThoughtSpot iframe</strong> and surface back to you as EmbedEvents over postMessage — they appear live in the Event Log tab.');
  root.innerHTML = '';
  root.append(lanes, list, foot);
}

// ═══ APIs USED — contextual REST + SDK surface for the current setup ═══════════
// A companion to the SDK Lifecycle tab: instead of narrating the iframe handshake, this lists
// every REST endpoint and SDK call the active configuration touches, grouped by where it runs.
// HTTP calls light up with a live count + last status as they actually fire (via window.__onApiCall).
const apiUsage = new Map(); // `${method} ${path}` -> { method, path, scope, count, lastStatus }
function recordApi({ scope = 'TS REST', method = 'GET', path = '', status } = {}) {
  if (!path) return;
  const key = `${method} ${path}`;
  let rec = apiUsage.get(key);
  if (!rec) { rec = { scope, method, path, count: 0, lastStatus: null }; apiUsage.set(key, rec); }
  rec.count += 1;
  if (status != null) rec.lastStatus = status;
  if (bottomTab === 'apis') renderApis();
}
window.__onApiCall = recordApi; // discovery.js / embed.js / auth.js report here

/** Build the contextual catalog of APIs this configuration uses (derived from state, like SDK Code). */
function apiCatalog(s) {
  const groups = [];
  const auth = s.authType !== 'None';

  const authItems = [
    { method: 'GET', path: '/api/rest/2.0/auth/session/user', scope: 'TS REST', desc: 'Verify the session and read user + current org (on Connect).' },
  ];
  const customTok = s.auth?.tokenType === 'custom';
  if (auth) authItems.push(
    { method: 'GET', path: '/api/auth/config', scope: 'playground', desc: 'Non-sensitive server bootstrap (host, allowlist, JIT/group guards).' },
    { method: 'POST', path: '/api/auth/token', scope: 'playground', desc: 'Mint a short-lived trusted-auth token. The server injects secret_key.' },
    customTok
      ? { method: 'POST', path: '/api/rest/2.0/auth/token/custom', scope: 'server→TS', desc: 'ABAC token mint — stamps variable_values for RLS (ts_var) with a required persist_option. Server-side only.' }
      : { method: 'POST', path: '/api/rest/2.0/auth/token/full', scope: 'server→TS', desc: 'ThoughtSpot token mint — server-side only; the secret never reaches the browser.' },
  );
  groups.push({ group: 'Auth & session', items: authItems });

  // Headless AI Insights uses only the Spotter AI REST endpoints — no SDK / embed surface.
  if (s.section === 'ai-insights') {
    groups.push({ group: 'Spotter AI (REST)', items: [
      { method: 'POST', path: '/api/rest/2.0/ai/relevant-questions/', scope: 'TS REST', desc: 'Suggest analytical questions for the data source (Spotter; needs CAN_USE_SPOTTER).' },
      { method: 'POST', path: '/api/rest/2.0/ai/answer/create', scope: 'TS REST', desc: 'Generate a single AI answer (search tokens + viz type) for a natural-language query.' },
      { method: 'POST', path: '/api/rest/2.0/searchdata', scope: 'TS REST', desc: "Run the answer's tokens against the data source to fetch the actual rows shown inline." },
    ] });
    return groups;
  }

  // Spotter MCP chat talks to the MCP server through the local relay — no TS REST calls of its own.
  if (s.section === 'spotter-chat') {
    groups.push({ group: 'Spotter MCP (relay)', items: [
      { method: 'POST', path: '/api/spotter-mcp/chat', scope: 'playground', desc: 'Relay one question to the Spotter 3 MCP server; streams session/text/answer events back as SSE.' },
      { method: 'POST', path: '/api/spotter-mcp/dashboard', scope: 'playground', desc: 'Pin the session\'s answers into a new Liveboard via the create_dashboard tool (outside the analysis session).' },
      { method: 'GET', path: '/api/spotter-mcp/health', scope: 'playground', desc: 'MCP connectivity check — returns the live tool list and the active label map.' },
      { method: 'GET', path: '/api/rest/2.0/auth/session/token', scope: 'TS REST', desc: 'Read the bearer behind YOUR session so the relay can forward it (browser-session auth only; it never mints).' },
    ] });
    groups.push({ group: 'Visual Embed SDK (answer charts)', items: [
      { method: 'SDK', path: `init({ thoughtSpotHost, authType: AuthType.${s.authType} })`, scope: 'visual-embed-sdk', desc: 'One-time SDK init — the answer embeds reuse this host + auth.' },
      { method: 'SDK', path: 'startAutoMCPFrameRenderer({ frameParams })', scope: 'visual-embed-sdk', desc: 'Watches the DOM and swaps each MCP answer iframe (iframe_url, tsmcp=true marker) for an authenticated embed. Without it charts render blank.' },
    ] });
    return groups;
  }

  const disc = [
    { method: 'POST', path: '/api/rest/2.0/metadata/search', scope: 'TS REST', desc: 'List worksheets/models and liveboards (+ tags) for the pickers.' },
  ];
  if (['liveboard', 'liveboard-custom', 'viz', 'ai-highlights'].includes(s.section))
    disc.push({ method: 'POST', path: '/api/rest/2.0/metadata/liveboard/data', scope: 'TS REST', desc: "List a liveboard's visualizations and derive custom-filter values." });
  if (s.section === 'personal-copy') disc.push(
    { method: 'GET', path: '/api/rest/2.0/auth/session/user', scope: 'TS REST', desc: "The signed-in user: the copy's owner." },
    { method: 'POST', path: '/api/rest/2.0/metadata/copyobject', scope: 'TS REST', desc: "Make the user's copy of the source Liveboard (once)." },
    { method: 'POST', path: '/api/rest/2.0/tags/assign', scope: 'TS REST', desc: 'Tag the copy pcopy:<source GUID>; with its author, the tag finds it again.' },
    { method: 'POST', path: '/api/rest/2.0/metadata/delete', scope: 'TS REST', desc: 'Reset to original: delete the copy, then make a new one.' },
  );
  if (s.section === 'custom-columns') disc.push(
    { method: 'POST', path: '/api/rest/2.0/metadata/tml/export', scope: 'TS REST', desc: "Read the Liveboard TML: which tiles are tables, and each tile's saved search query and model (direct call; needs CORS + export access)." },
    { method: 'POST', path: '/api/rest/2.0/metadata/search', scope: 'TS REST', desc: "include_details on the tile's model: which columns are measures (they always sit after attributes)." },
    { method: 'GET', path: '/api/rest/2.0/auth/session/user', scope: 'TS REST', desc: "The signed-in user's GUID, which keys the saved column preferences." },
  );
  if (s.section === 'liveboard-custom' && auth)
    disc.push({ method: 'POST', path: '/api/filter-values', scope: 'playground', desc: 'CORS-safe relay for filter values, using YOUR minted token (never an admin mint).' });
  groups.push({ group: 'Discovery (REST)', items: disc });

  const cls = (s.section === 'viz' && s.answerId) ? 'SearchEmbed' : META[s.section].cls;
  const sdk = [
    { method: 'SDK', path: `init({ thoughtSpotHost, authType: AuthType.${s.authType} })`, scope: 'visual-embed-sdk', desc: 'One-time SDK init with host + auth mode.' },
    { method: 'SDK', path: `new ${cls}('#ts-embed-container', { … })`, scope: 'visual-embed-sdk', desc: 'Instantiate the embed with your configured options.' },
    { method: 'SDK', path: 'embed.render()', scope: 'visual-embed-sdk', desc: 'Inject the iframe and open the postMessage bridge.' },
    { method: 'SDK', path: 'embed.on(EmbedEvent.*)', scope: 'visual-embed-sdk', desc: 'Subscribe to lifecycle / data / error / custom-action / save events.' },
    { method: 'SDK', path: 'embed.destroy()', scope: 'visual-embed-sdk', desc: 'Tear down before every re-render.' },
  ];
  if ((s.activeFilters.length || s.section === 'liveboard-custom') && s.section !== 'custom-columns' && s.section !== 'personal-copy')
    sdk.push({ method: 'SDK', path: 'embed.trigger(HostEvent.UpdateRuntimeFilters, …)', scope: 'visual-embed-sdk', desc: 'Apply runtime filters live — no re-render.' });
  if (displayByActive(s)) {
    const ev = { vizs: 'SetVisibleVizs', tabs: 'SetActiveTab', param: 'UpdateParameters' }[s.displayBy.mode];
    sdk.push({ method: 'SDK', path: `embed.trigger(HostEvent.${ev}, …)`, scope: 'visual-embed-sdk', desc: '“Display by” picker: switch the table / tab / parameter from the host.' });
  }
  sdk.push({ method: 'SDK', path: 'embed.trigger(HostEvent.Reload | Search | Navigate | SetVisibleVizs)', scope: 'visual-embed-sdk', desc: 'Drive the live embed from the host (Host events section).' });
  if (s.section === 'ai-highlights')
    sdk.push({ method: 'SDK', path: 'embed.trigger(HostEvent.AIHighlights)', scope: 'visual-embed-sdk', desc: 'Open the AI Highlights insights panel once the Liveboard renders.' });
  groups.push({ group: 'SDK (Visual Embed)', items: sdk });
  if (s.section === 'spotter-audience') groups.push({ group: 'Audience builder', items: Object.values(AUD_API) });

  const ex = [];
  if (['liveboard', 'liveboard-custom', 'viz', 'ai-highlights'].includes(s.section))
    ex.push({ method: 'POST', path: '/api/rest/2.0/report/liveboard', scope: 'TS REST', desc: 'Export the liveboard (PDF/XLSX/CSV/PNG); active filters bake in as override_filters.' });
  if (s.customActions.some(a => a.type === 'writeback'))
    ex.push({ method: 'POST', path: '/api/writeback', scope: 'playground', desc: 'Write-back custom-action sink (stub; requires TS_ALLOW_DEV_PROXY on the server).' });
  if (ex.length) groups.push({ group: 'Export & write-back', items: ex });

  // Webhook demo surface — the 🔔 Webhooks tab is always available, so always list its APIs.
  groups.push(WEBHOOK_API_GROUP);

  return groups;
}

// The webhook demo's REST + playground surface. Single source of truth: the APIs Used tab folds it
// into its catalog, and the 🔔 Webhooks tab renders it inline via renderWebhookApis().
const WEBHOOK_API_GROUP = { group: 'Webhooks (scheduled Liveboard)', items: [
  { method: 'POST', path: '/api/rest/2.0/webhooks/create', scope: 'TS REST', desc: 'Register the webhook endpoint for the LIVEBOARD_SCHEDULE event (npm run register-webhook).' },
  { method: 'POST', path: '/api/rest/2.0/schedules/create', scope: 'TS REST', desc: 'Create a Liveboard schedule with recipients (npm run schedule-liveboard) — then Send now to fire it.' },
  { method: 'POST', path: '/api/rest/2.0/report/liveboard', scope: 'TS REST', desc: 'Render the Liveboard export ThoughtSpot delivers as the webhook attachment (per recipient, with RLS).' },
  { method: 'POST', path: '/api/webhook', scope: 'playground', desc: 'Local receiver — parses the multipart delivery (JSON metadata + report file). Fail-closed (TS_ALLOW_WEBHOOK_SINK).' },
  { method: 'GET', path: '/api/webhook/events', scope: 'playground', desc: 'The 🔔 Webhooks tab polls this every 4s for received deliveries.' },
  { method: 'GET', path: '/api/webhook/file/:id/:fileId', scope: 'playground', desc: 'Download a delivered report attachment (what a recipient actually got).' },
] };

// One catalog entry → a row (method pill · path + desc · scope · live-count badge). Shared by the
// APIs Used tab and the inline webhook APIs panel so both stay pixel-identical.
function apiRow(it) {
  const row = el('div', 'api-row');
  const m = el('span', `api-method api-method--${it.method.toLowerCase()}`); m.textContent = it.method;
  const main = el('div', 'api-main');
  const path = el('div', 'api-path'); path.textContent = it.path;       // textContent: never parse as HTML
  const desc = el('div', 'api-desc'); desc.textContent = it.desc;
  main.append(path, desc);
  // Docs links are constants in this file; still only ever link to the ThoughtSpot developer docs.
  if (it.docs && /^https:\/\/developers\.thoughtspot\.com\//.test(it.docs)) {
    const a = el('a', 'api-docs'); a.href = it.docs; a.target = '_blank'; a.rel = 'noopener'; a.textContent = 'Docs ↗';
    main.appendChild(a);
  }
  const scope = el('span', 'api-scope'); scope.textContent = it.scope;
  row.append(m, main, scope);
  const rec = apiUsage.get(`${it.method} ${it.path}`);
  if (rec && rec.count) {
    const ok = !(rec.lastStatus >= 400);
    const badge = el('span', 'api-badge' + (ok ? '' : ' api-badge--err'));
    badge.textContent = `✓ ${rec.count}${rec.lastStatus ? ' · ' + rec.lastStatus : ''}`;
    row.appendChild(badge);
  }
  return row;
}

function renderApis() {
  const root = $('#pane-apis');
  if (!root) return;
  root.innerHTML = '';
  const intro = el('div', 'flow-foot',
    'Every REST + SDK call the current setup uses. <strong>TS REST</strong> = direct to ThoughtSpot · <strong>playground</strong> = this tool’s Node server · <strong>server→TS</strong> = server-side only · <strong>visual-embed-sdk</strong> = inside the iframe. A green badge marks calls that have fired this session.');
  root.appendChild(intro);
  apiCatalog(getState()).forEach(g => {
    const sec = el('div', 'api-group');
    sec.appendChild(el('div', 'api-group-t', g.group));
    g.items.forEach(it => sec.appendChild(apiRow(it)));
    root.appendChild(sec);
  });
}

// ── 🔔 Webhooks tab: inline "APIs used" panel ───────────────────────────────
// The webhook demo's own endpoints, right where the deliveries land — the APIs Used tab lists them
// too, but you shouldn't have to leave the inbox to see what wire calls make it work. Lives outside
// #wh-list so the 4s poll never rebuilds it; rebuilt on each open so live-count badges stay current.
function toggleWebhookApis() {
  const panel = $('#wh-apis');
  const btn = $('#wh-apis-toggle');
  if (!panel) return;
  const show = panel.hidden;
  if (show) renderWebhookApis(panel);
  panel.hidden = !show;
  if (btn) btn.setAttribute('aria-expanded', String(show));
}

function renderWebhookApis(panel) {
  panel.replaceChildren();
  const intro = el('div', 'wh-apis-intro',
    'The wire calls behind this tab. <strong>TS REST</strong> = direct to ThoughtSpot · <strong>playground</strong> = this tool’s Node server. A green badge marks calls that fired this session.');
  panel.appendChild(intro);
  const sec = el('div', 'api-group');
  WEBHOOK_API_GROUP.items.forEach(it => sec.appendChild(apiRow(it)));
  panel.appendChild(sec);
  const foot = el('div', 'wh-apis-foot'); foot.textContent = 'See the ⚯ APIs Used tab for the full contextual catalog. Full walkthrough: docs/webhook-inbox-demo.md';
  panel.appendChild(foot);
}

// Re-render the live views whenever shared state changes.
subscribe(() => {
  if (bottomTab === 'code') refreshCode();
  if (bottomTab === 'apis') renderApis();
});
