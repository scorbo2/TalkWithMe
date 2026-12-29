/**
 * state.js — Shared application state and DOM references.
 *
 * All modules read from and write to these globals. This avoids circular
 * dependencies between feature modules while keeping a single source of truth.
 */

/* ==========================================================================
   Application State
   ========================================================================== */

let personas = [];
let selectedPersona = null;
let personaNameMentionsEnabled = true;
let maxPersonaReplies = 1;
let maxTurnsForContext = 6;
// Chat-bubble avatar size (docs/feature_avatar_size.md) — display-only.
// These names mirror AVATAR_SIZES in app/config.py (the API contract) and the
// body[data-avatar-size] rules in static/style.css (the CSS contract);
// tests/test_avatar_size.js cross-checks them against the modal's <select>.
// "medium" is the size the UI shipped with before the option existed, so it is
// both the default and the stylesheet's :root token value — which is also why
// it is the ONE name here with no CSS override of its own.
const AVATAR_SIZES = ["small", "medium", "large", "x-large"];
const DEFAULT_AVATAR_SIZE = "medium";
let avatarSize = DEFAULT_AVATAR_SIZE;
let ttsEnabled = false;
let ttsAvailable = false;
let ttsStreaming = false;
let ttsServerType = "";
// Engine-axis fact from /api/tts/health: does the CONNECTED TTS engine demand
// a transcript of each persona's reference clip? Never stored on a persona —
// the same persona may or may not need one depending on the server configured
// right now (issue #164). Only the sidebar's mute badge reads it.
let ttsReferenceTextRequired = false;
let sttAvailable = false;
let isStreaming = false;

// Chat room state
let currentChatRoom = "default";
let allChatRooms = [];
let roomPersonas = {};

// Microphone / STT state
let mediaRecorder = null;
let recordedChunks = [];

// Non-streaming: FIFO audio queue
const audioQueue = [];
let audioCtx = null;
let isPlayingAudio = false;

// Stop button (docs/feature_stop_button.md) — a temporary "mute". While
// true, audio is still fetched and persisted (replay buttons included),
// but never played. Set by the stop button; cleared by the next user
// prompt or a manual replay click.
let audioPlaybackStopped = false;

// Cancel-on-stop (docs/feature_cancel_tts_on_stop.md) — the saved
// tts.cancel_generation_on_stop setting. When true, clicking stop ALSO
// cancels the current response's TTS work (queued sentences dropped,
// in-flight /api/tts fetches aborted, backend synthesis cancelled); when
// false (the default) stop stays the original temporary mute. Applied at
// page load (app.js loadGeneralSettings) and after every settings save
// (settings.js submitSettings) — never edited at runtime on its own.
let ttsCancelOnStop = false;

// Playback transport settings (docs/spec-play-playback-comprehensive.md,
// R5/R6) — the saved playback.restart_full_sequence /
// playback.resume_from_selection settings, applied at page load
// (app.js loadGeneralSettings) and after every General-dialog save
// (gen-settings.js). Both default false (strict === true): the
// pre-feature single-item replay semantics stay byte for byte.
let playbackRestartFullSequence = false;
let playbackResumeFromSelection = false;

// In-flight /api/tts fetches, registered ONLY while ttsCancelOnStop is
// true: each fetch stores its AbortController here keyed by the message ID
// it synthesizes for, so stopAudioPlayback() can abort exactly the stopped
// response's fetches and leave other responders' in-flight work alone.
// fetchTTS() removes its entry when the fetch settles. A Map rather than a
// Set because the cancel is per-message (the same belongsToMessage rule
// the voice-verdict path uses).
const ttsFetchAborts = new Map();

// Streaming TTS state
let sentenceBuffer = "";
let currentStreamingPersona = null;

// Streaming: decoupled fetch queue and decoded-buffer playback queue
const ttsRequestQueue = [];
const audioBufferQueue = [];
let isFetchingTTS = false;
let isPlayingAudioBuffer = false;

// Streaming TTS resilience: the message IDs whose voice has been refused for
// good — a failure the SERVER labelled with a refusal class
// (`refusal: "engine"`: text this engine has nothing to speak, or this
// persona's reference clip has no recognizable speech inside the transcribable
// window; `"persona_files"`: the persona is missing a file the connected
// engine demands). Never a status code: /api/tts answers 422 for those verdicts
// AND for a request body FastAPI rejected before the handler ran, and only the
// first is a verdict (issue #173 — see isVoiceVerdict in static/tts.js).
// The verdict is about the engine/persona pairing, not about the sentence, so
// every remaining sentence of THAT message would burn a serialized synthesis
// slot to hear the same answer.
//
// Keyed by message ID, deliberately NOT a single "this reply" flag: a TTS
// fetch is in flight for as long as one synthesis (seconds), so a verdict for
// persona A lands while persona B's row is already the current one. A shared
// flag let A's late verdict mute B's whole reply and print A's explanation under
// B's bubble — with max_persona_replies > 1, and routinely in the echo
// chamber, where the LLM emits every responder long before the first
// synthesis finishes. Each message is judged on its own verdict only.
//
// resetTtsReplyState() clears it on every "start" event — streaming or not,
// because processAudioQueue records verdicts into this same set and has no
// other clear site — so the set stays bounded to one reply and a broken voice
// never mutes the session.
//
// A verdict needs an owner. An ID is added only when isKnownMessageId() says
// the asking item carried one, so this set can never hold a blank key (issue
// #174): when the "start" event carried no message_id it carried none for the
// whole turn, and a null key would silently stand in for every responder in it
// — see handleUnvoiceableVerdict and belongsToMessage().
//
// ACCEPTED CONSEQUENCE of reading a refusal as a statement about the pairing
// (issue #169): a mixed-script reply on a narrow engine can lose audio the
// old letter-table pre-filter kept, because ONE refused sentence condemns the
// whole message. Deliberate — the alternative was the client-side script table
// that caused #169 — and pinned by tests/test_tts_resilience.js.
const ttsBrokenMessageIds = new Set();

// Every BufferSource currently producing sound. A Set rather than a
// single "current source" reference, because two sources can legitimately
// overlap (a double-clicked play button, or a manual play while the
// message's live TTS is still finishing). The stop button is enabled
// exactly while this set is non-empty, and stops every member at once.
const activeAudioSources = new Set();

// Chat persistence — track message IDs for audio association
let pendingUserMessageId = null; // UUID generated before sending, used for STT audio
// UUID issued by the server in the "start" event; stamped onto TTS items at enqueue time
let currentAssistantMessageId = null;
let currentAssistantRow = null; // The active assistant bubble row (updated on each "start" event)

const THEME_STORAGE_KEY = "talkwithme_theme";

/* ==========================================================================
   DOM References — grouped by the module that uses them
   ========================================================================== */

// Main UI (used by chat.js, stt.js, app.js)
const messagesEl = document.getElementById("messages");
const inputEl = document.getElementById("message-input");
const sendBtn = document.getElementById("btn-send");
const micBtn = document.getElementById("btn-mic");
const newChatBtn = document.getElementById("btn-new-chat");
const stopAudioBtn = document.getElementById("btn-stop-audio");
const ttsToggleBtn = document.getElementById("btn-tts-toggle");
const ttsIcon = document.getElementById("tts-icon");
const personaListEl = document.getElementById("persona-list");
const themeSelectEl = document.getElementById("theme-select");

// Chat room selector (used by chatrooms.js)
const chatRoomDropdown = document.getElementById("chat-room-dropdown");
const echoChamberToggle = document.getElementById("echo-chamber-toggle");
const btnAddPersona = document.getElementById("btn-add-persona");

// Persona Editor (used by persona.js)
const personaEditorOverlay = document.getElementById("persona-editor-overlay");
const peListView = document.getElementById("pe-list-view");
const peFormView = document.getElementById("pe-form-view");
const peListEl = document.getElementById("pe-list");
const peFormTitle = document.getElementById("pe-form-title");
const peFormError = document.getElementById("pe-form-error");
const peForm = document.getElementById("pe-form");
const peConfirmOverlay = document.getElementById("pe-confirm-overlay");
const peConfirmMsg = document.getElementById("pe-confirm-msg");

// Persona Editor form fields
const pfName = document.getElementById("pf-name");
const pfDescription = document.getElementById("pf-description");
const pfSystemPrompt = document.getElementById("pf-system-prompt");
const pfRouterHints = document.getElementById("pf-router-hints");
const pfAvatarColor = document.getElementById("pf-avatar-color");
const pfReferenceAudioLanguage = document.getElementById("pf-reference-audio-language");
const pfAvatarImage = document.getElementById("pf-avatar-image");      // <input type=file>
const pfAvatarPreview = document.getElementById("pf-avatar-preview");
const pfAvatarRemoveBtn = document.getElementById("pf-avatar-remove");
const pfReferenceAudio = document.getElementById("pf-reference-audio"); // <input type=file>
const pfAudioStatus = document.getElementById("pf-audio-status");
const pfAudioPlayBtn = document.getElementById("pf-audio-play");
const pfAudioRemoveBtn = document.getElementById("pf-audio-remove");
const pfReferenceAudioTx = document.getElementById("pf-reference-audio-transcript");
const pfAllowToolCalls = document.getElementById("pf-allow-tool-calls");
const pfMemorySize = document.getElementById("pf-memory-size");
const pfMemoriesClearBtn = document.getElementById("pf-memories-clear");

// Persona editor editing state
let peEditingName = null;

// Chat Rooms Editor (used by chatrooms.js)
const chatroomsOverlay = document.getElementById("chatrooms-overlay");
const crListEl = document.getElementById("cr-list");
const crFormError = document.getElementById("cr-form-error");
const crNewForm = document.getElementById("cr-new-form");
const crNameInput = document.getElementById("cr-name-input");
const crConfirmOverlay = document.getElementById("cr-confirm-overlay");
const crConfirmMsg = document.getElementById("cr-confirm-msg");

// Persona Picker (used by chatrooms.js)
const personaPickerOverlay = document.getElementById("persona-picker-overlay");
const ppListEl = document.getElementById("pp-list");
let ppSelectedNames = [];

// Settings Modal (used by settings.js)
const settingsOverlay = document.getElementById("settings-overlay");
const settingsForm = document.getElementById("settings-form");
const settingsError = document.getElementById("settings-error");

// Settings form fields — LLM
const sfLlmBaseUrl = document.getElementById("sf-llm-base-url");
const sfLlmModel = document.getElementById("sf-llm-model");
const sfLlmMaxTokens = document.getElementById("sf-llm-max-tokens");
const sfLlmTemperature = document.getElementById("sf-llm-temperature");
// UI-managed LLM API key (docs/feature_api_key.md): the password input is
// never pre-filled with a stored key; the status line reports
// configured/source without ever revealing the value; the clear button
// only shows when a file key exists.
const sfLlmApiKey = document.getElementById("sf-llm-api-key");
const sfLlmApiKeyStatus = document.getElementById("sf-llm-api-key-status");
const sfLlmApiKeyClear = document.getElementById("sf-llm-api-key-clear");

// Settings form fields — TTS
const sfTtsEnabled = document.getElementById("sf-tts-enabled");
const sfTtsFields = document.getElementById("sf-tts-fields");
const sfTtsBaseUrl = document.getElementById("sf-tts-base-url");
// Reconnect button beside the Base URL (plan M4.1): re-probe the URL
// currently in the field (which may be an unsaved edit) and re-render the
// dynamic parameter section in place — no save + reopen required.
const sfTtsCapRefreshBtn = document.getElementById("sf-tts-cap-refresh");
// "Reset to defaults" button above the dynamic parameter list (plan M4.2):
// re-renders the section from an EMPTY saved-values map — the first-connect
// state — so every widget shows the engine's declared default (or blank =
// "let the engine decide"). Local until Save; a no-op with no doc loaded.
const sfTtsCapResetBtn = document.getElementById("sf-tts-cap-reset");
// Dynamic TTS section (TTS generification, plan M4): containers filled by
// renderTtsInfo() / renderTtsParameters() from the engine's /capabilities doc.
const sfTtsInfo = document.getElementById("sf-tts-info");
const sfTtsParams = document.getElementById("sf-tts-params");
const sfTtsTimeout = document.getElementById("sf-tts-timeout");
const sfTtsStreaming = document.getElementById("sf-tts-streaming");
// Cancel-on-stop option (docs/feature_cancel_tts_on_stop.md): collected
// into the PUT /api/settings tts section and applied to the ttsCancelOnStop
// runtime flag on save.
const sfTtsCancelOnStop = document.getElementById("sf-tts-cancel-on-stop");
const sfTtsServerType = document.getElementById("sf-tts-server-type");

// Settings form fields — STT
const sfSttEnabled = document.getElementById("sf-stt-enabled");
const sfSttFields = document.getElementById("sf-stt-fields");
const sfSttBaseUrl = document.getElementById("sf-stt-base-url");
const sfSttTimeout = document.getElementById("sf-stt-timeout");

// General Settings Modal (used by gen-settings.js)
const genSettingsOverlay = document.getElementById("gen-settings-overlay");
const genSettingsForm = document.getElementById("gen-settings-form");
const genSettingsError = document.getElementById("gen-settings-error");
const gsfMaxPersonaReplies = document.getElementById("gsf-max-persona-replies");
const gsfPersonaNameMentions = document.getElementById("gsf-persona-name-mentions");
const gsfMaxTurnsForContext = document.getElementById("gsf-max-turns-for-context");
const gsfGlobalSystemPrompt = document.getElementById("gsf-global-system-prompt");
const gsfShowToolCalls = document.getElementById("gsf-show-tool-calls");
const gsfEnablePersonaMemories = document.getElementById("gsf-enable-persona-memories");
const gsfAvatarSize = document.getElementById("gsf-avatar-size");
const gsfPlaybackRestartFullSequence = document.getElementById("gsf-playback-restart-full-sequence");
const gsfPlaybackResumeFromSelection = document.getElementById("gsf-playback-resume-from-selection");

// Header transport buttons (docs/spec-play-playback-comprehensive.md R2-R4).
// Null until the header markup exists (and in the Node suites that never
// build them) — updateTransportButtonUI() null-guards every touch. The
// stop button's own ref/enable-disable discipline is deliberately untouched
// (R7): these three never read or write stopAudioBtn.
const pausePlayBtn = document.getElementById("btn-pause-play");
const skipBackBtn = document.getElementById("btn-skip-back");
const skipForwardBtn = document.getElementById("btn-skip-forward");
