import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

import type { AnyRecord, ProviderPermissionDecision } from '@/shared/types.js';
import crossSpawn from 'cross-spawn';

import {
  appendFilesInputTag,
  appendImagesInputTag,
  parseFilesInputTag,
  parseImagesInputTag,
} from '@/shared/image-attachments.js';
import {
  createNotificationEvent,
  notifyRunFailed,
  notifyRunStopped,
  notifyUserIfEnabled,
} from '@/modules/notifications/index.js';
import { PiRpcClient } from '@/modules/providers/list/pi/pi-rpc.client.js';
import type { PiRpcExit, PiRpcRecord } from '@/modules/providers/list/pi/pi-rpc.client.js';
import type {
  NormalizedMessage,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
} from '@/shared/types.js';
import {
  AppError,
  createCompleteMessage,
  createNormalizedMessage,
  flattenPromptForWindowsShell,
  readObjectRecord,
} from '@/shared/utils.js';

// cross-spawn resolves .cmd shims/PATHEXT on Windows and delegates to
// child_process.spawn everywhere else. Main runs go through `PiRpcClient`;
// this spawn is what a side question's one-shot fork still uses.
const spawnFunction = crossSpawn;

// The orchestrator is JavaScript; the cast keeps its event builder typed here.
const notificationEvent = createNotificationEvent as unknown as (event: AnyRecord) => unknown;

/**
 * The name a pi extension's question to the user travels under on the
 * permission channel. It is not a tool: the name routes the request to the
 * client's PiExtensionDialog panel and keys it in the pending list, so a page
 * refresh replays it like any other prompt. The client keeps its own copy of
 * this string in `src/shared/constants.ts`.
 */
const PI_DIALOG_TOOL_NAME = 'PiExtensionDialog';

/**
 * How long before a dialog's own timeout its prompt is retracted here. pi
 * resolves the dialog itself at the timeout — a dismissal, the same answer
 * this side would give — and says nothing about it on the stream, so the
 * retraction is timed from here, slightly ahead so it is reported as a
 * timeout rather than as the run moving on.
 */
const DIALOG_TIMEOUT_LEAD_MS = 100;

/** Handle registered in the process table by a side-question fork. */
type PiProcessHandle = ChildProcess & { sessionId?: string; aborted?: boolean };

/**
 * How long an aborted run gets to report `agent_settled` before its child is
 * signalled. An abort normally settles within milliseconds; the grace exists
 * for a tool that is slow to stop, and a run that has to be terminated is
 * reported as one that failed to stop.
 */
const ABORT_SETTLE_GRACE_MS = 8_000;

/**
 * How long the run's first command gets to answer. It is the one gated by
 * pi's startup, which installs the packages a settings file names before it
 * reads stdin — a first start after adding one can take well over half a
 * minute on a slow network, and failing the run there would only make the
 * user try again. Every command after it is answered in milliseconds.
 */
const STARTUP_TIMEOUT_MS = 120_000;

/** The extension UI methods that block the agent until a response arrives. */
const DIALOG_METHODS = new Set(['select', 'confirm', 'input', 'editor']);

/**
 * Options the pi runtime reads from one run call.
 *
 * `permissionMode` and `effort` are deliberately absent: pi has no permission
 * prompt and no reasoning-effort option that maps onto a run, so neither can
 * be forwarded. (A thinking level exists, but nothing sends it yet.)
 */
type PiRunOptions = {
  sessionId?: string | null;
  projectPath?: string;
  cwd?: string;
  model?: string | null;
  sessionSummary?: string;
  images?: unknown;
  files?: unknown;
  /** Set by callers with nobody to show a dialog to (the agent API, commit messages). */
  unattended?: boolean;
};

/** Cumulative per-run usage counters pi attaches to its streaming events. */
type PiUsageCounters = {
  input?: number;
  output?: number;
  cacheRead?: number;
  totalTokens?: number;
  cost?: { total?: number };
};

/**
 * Mutable state of one live run, shared between the run function and the
 * abort and steer entry points. Registered in the run table before the resume
 * model resolves, so an abort that lands in that window is not reported as
 * "not running" and cannot be followed by a spawn the caller never wanted.
 */
type PiRunState = {
  aborted: boolean;
  client: PiRpcClient | null;
  abortTimer: NodeJS.Timeout | null;
  /** True once pi accepted the run's prompt, and false again once it settled. */
  turnOpen: boolean;
  /**
   * The gateway's ids for the messages steered into this turn, in the order
   * pi reads them. Each user echo after the turn's own prompt is one of them.
   */
  steeredMessageIds: string[];
  /** The ids of the extension dialogs this run is waiting on an answer for. */
  pendingDialogs: Set<string>;
};

/** What a pi extension asked the user, as the client's dialog panel reads it. */
type PiDialogInput = {
  method: string;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
};

/**
 * One extension dialog waiting for the user's answer. The extension is
 * blocked until pi gets the response, so every pending dialog is also in
 * `pendingDialogs`, where the permission gateway finds it by request id and
 * a reconnecting client finds it by session.
 */
type PiPendingDialog = {
  requestId: string;
  /** The app session id, which is what a reconnecting client lists pending prompts by. */
  appSessionId: string | null;
  input: PiDialogInput;
  receivedAt: Date;
  /** Answers pi. Only called once: the dialog is removed before it runs. */
  respond(response: Record<string, unknown>): void;
  /** Retracts or resolves the prompt on every attached tab. */
  notify(kind: 'permission_resolved' | 'permission_cancelled', reason?: string): void;
  /** Drops the dialog from its run's own set, so the run does not answer for it twice. */
  forget(): void;
  timer: NodeJS.Timeout | null;
};

const pendingDialogs = new Map<string, PiPendingDialog>();

/** What the record handler needs from the run it belongs to. */
type PiRecordContext = {
  ws: ProviderRuntimeWriter;
  /** The app session id the caller supplied, when it supplied one. */
  sessionId: string | null;
  getCapturedSessionId(): string | null;
  setUsage(usage: PiUsageCounters): void;
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[];
  respond(response: Record<string, unknown>): void;
  /** A user message pi has just read into the conversation, after the prompt. */
  onUserEcho(message: Record<string, unknown>): void;
  /**
   * Offers an extension dialog to the run. Resolves true when the run took
   * it — the user will be asked — and false when nobody can answer, in which
   * case the record handler cancels it.
   */
  onDialog(record: PiRpcRecord): boolean;
  markSettled(): void;
};

const activeRuns = new Map<string, PiRunState>();

/**
 * The finishing promise of the latest run started per session key.
 *
 * Runs on one session take turns. `interruptActiveRun` aborts a run and
 * prompts again in the same breath, so the next `run` call can arrive while
 * the aborted child is still settling; two pi processes appending to one
 * session file would interleave their entries, so the newcomer waits.
 */
const sessionTurns = new Map<string, Promise<void>>();

/**
 * Builds the `pi --mode rpc` argument vector for one run.
 *
 * Verified against pi 1.5:
 * - `--mode rpc` keeps the process alive and reads commands from stdin;
 * - `--session` resumes a provider session by its full uuid, and pi refuses
 *   a session that belongs to another working directory;
 * - `--model` accepts a bare model id or a `provider/model` pair;
 * - there is no `--dir`/`--cwd` flag — the working directory is the spawn
 *   `cwd` option.
 *
 * Exported for the runtime tests only.
 */
export function buildPiArgs({
  providerSessionId,
  model,
}: {
  providerSessionId?: string | null;
  model?: string | null;
}): string[] {
  const args = ['--mode', 'rpc'];
  if (providerSessionId) {
    args.push('--session', providerSessionId);
  }
  if (model) {
    args.push('--model', model);
  }
  return args;
}

/**
 * Maps pi's cumulative usage counters onto the token-budget shape the chat
 * composer reads (`inputTokens`/`outputTokens`/`used`/`breakdown`, mirroring
 * the opencode runtime), keeping pi's own totals and cost as extra fields.
 *
 * pi reports cache reads separately; like opencode, they count as input.
 */
function readPiTokenBudget(usage: PiUsageCounters | null): {
  used: number;
  inputTokens: number;
  outputTokens: number;
  breakdown: { input: number; output: number };
  totalTokens: number;
  cost?: number;
} | null {
  if (!usage || typeof usage !== 'object') {
    return null;
  }

  const inputTokens = Number(usage.input || 0) + Number(usage.cacheRead || 0);
  const outputTokens = Number(usage.output || 0);
  const used = Number(usage.totalTokens || 0) || inputTokens + outputTokens;
  if (used <= 0) {
    return null;
  }

  return {
    used,
    inputTokens,
    outputTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
    totalTokens: Number(usage.totalTokens || 0),
    cost: usage.cost && typeof usage.cost === 'object' ? usage.cost.total : undefined,
  };
}

/**
 * Reads the usage counters off one session event.
 *
 * pi 0.85.x carried usage at the top level; pi 1.4 nests it inside the
 * `message` record (e.g. on `turn_end`). Read both so the run's final
 * accounting still reaches the token-budget status frame.
 */
function readEventUsage(record: PiRpcRecord): PiUsageCounters | null {
  const direct = record.usage;
  if (direct && typeof direct === 'object') {
    return direct as PiUsageCounters;
  }
  const nested = readObjectRecord(readObjectRecord(record.message)?.usage);
  return nested ? nested as unknown as PiUsageCounters : null;
}

/** The text of a pi user message, whose content is a string or text blocks. */
function readUserMessageText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((block) => (readObjectRecord(block)?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join('');
}

/**
 * Reads a dialog request into what the client's panel draws from. Only the
 * fields the request carried are kept, so the prompt on the wire says what
 * the extension asked and nothing else.
 */
function readDialogInput(record: PiRpcRecord): PiDialogInput {
  const input: PiDialogInput = { method: String(record.method) };
  for (const field of ['title', 'message', 'placeholder', 'prefill'] as const) {
    if (typeof record[field] === 'string') {
      input[field] = record[field];
    }
  }
  if (Array.isArray(record.options)) {
    input.options = record.options.filter((option): option is string => typeof option === 'string');
  }
  return input;
}

/** The text a selected option or typed answer comes back as, whatever shape the client sent it in. */
function readDecisionValue(decision: ProviderPermissionDecision): string {
  const updatedInput = decision.updatedInput;
  if (typeof updatedInput === 'string') {
    return updatedInput;
  }
  const value = readObjectRecord(updatedInput)?.value;
  return typeof value === 'string' ? value : '';
}

/**
 * Takes a pending dialog out of both tables and stops its timer: the one
 * place a dialog stops being pending, whichever way it ends.
 */
function takePendingDialog(requestId: string): PiPendingDialog | null {
  const dialog = pendingDialogs.get(requestId);
  if (!dialog) {
    return null;
  }
  if (dialog.timer) {
    clearTimeout(dialog.timer);
    dialog.timer = null;
  }
  pendingDialogs.delete(requestId);
  dialog.forget();
  return dialog;
}

/**
 * Answers a pending extension dialog with the user's decision and resolves
 * the prompt on every tab. The gateway broadcasts each decision to every
 * provider, so an id that is not a pending pi dialog is simply not ours.
 *
 * `confirm` is answered with the decision's `allow` either way: a declined
 * confirmation is a real "no", not a dismissal. For the other methods a
 * decline dismisses the dialog — the extension then gets `undefined` — and an
 * approval carries the chosen option or typed text as `value`.
 *
 * Consumer: `piRuntime.permissions` (the provider registry).
 */
function resolvePiDialog(requestId: string, decision: ProviderPermissionDecision): void {
  const dialog = takePendingDialog(requestId);
  if (!dialog) {
    return;
  }

  const response: Record<string, unknown> = { type: 'extension_ui_response', id: requestId };
  if (dialog.input.method === 'confirm') {
    response.confirmed = decision.allow !== false;
  } else if (decision.allow === false) {
    response.cancelled = true;
  } else {
    response.value = readDecisionValue(decision);
  }
  dialog.respond(response);
  dialog.notify('permission_resolved');
}

/**
 * Dismisses a pending dialog pi is never going to get an answer to — its own
 * timeout passed, the run was aborted, or the run ended — and retracts the
 * prompt. The extension sees a dismissal and takes its fail-closed path.
 */
function cancelPiDialog(requestId: string, reason: 'timeout' | 'aborted' | 'run ended'): void {
  const dialog = takePendingDialog(requestId);
  if (!dialog) {
    return;
  }
  dialog.respond({ type: 'extension_ui_response', id: requestId, cancelled: true });
  dialog.notify('permission_cancelled', reason);
}

/** The dialogs of `sessionId` still waiting, in the shape a reconnecting client replays. */
function listPendingPiDialogs(sessionId: string): unknown[] {
  const pending: unknown[] = [];
  for (const dialog of pendingDialogs.values()) {
    if (dialog.appSessionId === sessionId) {
      pending.push({
        requestId: dialog.requestId,
        toolName: PI_DIALOG_TOOL_NAME,
        input: dialog.input,
        sessionId,
        receivedAt: dialog.receivedAt,
      });
    }
  }
  return pending;
}

/**
 * Handles one record `pi --mode rpc` wrote to stdout that is not the answer
 * to a command the run is waiting on: a session event, an extension UI
 * request, a late or unmatched response, or a line that is not JSON.
 *
 * Exported for the runtime tests only; the run passes a ctx bag because the
 * mutable state (captured session id, last usage) lives in the run closure.
 *
 * - Session events are mapped by `context.normalizeMessage`; the runtime
 *   never interprets their contents itself. The latest usage wins, as the
 *   run's final accounting.
 * - A user message pi reads into the conversation is handed to
 *   `onUserEcho`, which decides whether it is the turn's own prompt or a
 *   steered message the transcript has not seen yet.
 * - `agent_settled` is what the run waits on. `agent_end` only closes one
 *   low-level run: retries, compaction recovery and queued messages can still
 *   follow it.
 * - An extension dialog (`select`/`confirm`/`input`/`editor`) blocks the
 *   agent until it is answered. It is offered to the run (`onDialog`), which
 *   turns it into a permission request the user answers. A run with nobody to
 *   ask declines it: the extension gets `undefined`/`false`, its fail-closed
 *   path, and the user is told why. Without either, a run that reached such a
 *   dialog would hang until aborted. Fire-and-forget UI records (`notify`,
 *   `setStatus`, `setWidget`, ...) need no answer and are ignored.
 * - A `response` nobody awaits is either pi rejecting a malformed command or
 *   a late answer to a request that already timed out; only the rejection is
 *   worth a row.
 * - A non-JSON line is dropped. Stdout is reserved for protocol records; the
 *   usual source is an extension logging with `console.log`, and forwarding
 *   it into the transcript would pass a stray log line off as model output.
 */
export function handlePiRecord(record: PiRpcRecord, ctx: PiRecordContext): void {
  const sessionId = ctx.getCapturedSessionId() || ctx.sessionId || null;

  if (record.type === 'unparseable') {
    console.warn('[Pi] Ignored a non-protocol line on stdout:', String(record.line).slice(0, 200));
    return;
  }

  if (record.type === 'response') {
    if (record.success === false) {
      ctx.ws.send(createNormalizedMessage({
        kind: 'error',
        content: `pi: ${typeof record.error === 'string' ? record.error : 'unanswered command failed'}`,
        sessionId,
        provider: 'pi',
      }));
    }
    return;
  }

  if (record.type === 'extension_ui_request') {
    const method = typeof record.method === 'string' ? record.method : '';
    if (!DIALOG_METHODS.has(method) || typeof record.id !== 'string') {
      return;
    }
    if (ctx.onDialog(record)) {
      return;
    }
    ctx.respond({ type: 'extension_ui_response', id: record.id, cancelled: true });
    const title = typeof record.title === 'string' ? `: "${record.title}"` : '';
    ctx.ws.send(createNormalizedMessage({
      kind: 'error',
      content: `A pi extension asked for input (${method}${title}). Nobody can answer here, so the request was declined.`,
      sessionId,
      provider: 'pi',
    }));
    return;
  }

  const usage = readEventUsage(record);
  if (usage) {
    ctx.setUsage(usage);
  }

  if (record.type === 'message_end') {
    const message = readObjectRecord(record.message);
    if (message?.role === 'user') {
      ctx.onUserEcho(message);
    }
  }

  for (const message of ctx.normalizeMessage(record, sessionId)) {
    ctx.ws.send(message);
  }

  if (record.type === 'agent_settled') {
    ctx.markSettled();
  }
}

/** Reads one field out of an `AppError`'s details, when it is there. */
function readErrorDetail(error: unknown, key: string): unknown {
  if (!(error instanceof AppError) || !error.details || typeof error.details !== 'object') {
    return undefined;
  }
  return (error.details as Record<string, unknown>)[key];
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runPiSession(
  command: string,
  options: PiRunOptions = {},
  ws: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  const {
    sessionId,
    projectPath,
    cwd,
    model,
    sessionSummary,
    images,
    files,
  } = options;
  // Callers pass the stable app session id; the CLI resumes with the
  // provider-native id recorded on the session row.
  const providerSessionId = context.resolveProviderSessionId(sessionId);
  const workingDir = cwd || projectPath || process.cwd();
  // Run-table key: the app session id when the caller supplied one, so
  // abort-by-app-id always works.
  const runKey = sessionId || `pi-${Date.now()}`;

  let capturedSessionId: string | null = providerSessionId;
  let sessionCreatedSent = false;
  let lastUsage: PiUsageCounters | null = null;
  let sawAgentSettled = false;
  let exitInfo: PiRpcExit | null = null;
  let userEchoes = 0;
  // Unified lifecycle contract: exactly one terminal `complete` per run,
  // and none for an aborted run (the gateway sends that one).
  let completeSent = false;
  let notificationSent = false;

  // The flags set from callbacks are read through accessors: TypeScript's
  // control-flow analysis does not follow assignments made inside callbacks
  // and would otherwise narrow each variable to its initial value.
  const hasSettled = (): boolean => sawAgentSettled;
  const readExit = (): PiRpcExit | null => exitInfo;

  const state: PiRunState = {
    aborted: false,
    client: null,
    abortTimer: null,
    turnOpen: false,
    steeredMessageIds: [],
    pendingDialogs: new Set(),
  };
  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });

  const reportedSessionId = (): string => sessionId || capturedSessionId || runKey;
  const contentSessionId = (): string | null => capturedSessionId || sessionId || null;

  const registerSession = (nextSessionId: string): void => {
    if (!nextSessionId || capturedSessionId === nextSessionId) {
      return;
    }

    capturedSessionId = nextSessionId;
    // Legacy/direct callers without an app session id can abort by the
    // provider-native id once it is known.
    if (!sessionId) {
      activeRuns.set(capturedSessionId, state);
    }
    if (ws.setSessionId) {
      ws.setSessionId(capturedSessionId);
    }

    // Contract: a brand-new provider session announces `session_created`
    // once, and the writer learns the id before any content event.
    if (!providerSessionId && !sessionCreatedSent) {
      sessionCreatedSent = true;
      ws.send(createNormalizedMessage({
        kind: 'session_created',
        newSessionId: capturedSessionId,
        sessionId: capturedSessionId,
        provider: 'pi',
      }));
    }
  };

  const sendComplete = (exitCode: number | null): void => {
    if (completeSent) {
      return;
    }
    completeSent = true;
    ws.send(createCompleteMessage({
      provider: 'pi',
      sessionId: reportedSessionId(),
      actualSessionId: capturedSessionId || null,
      exitCode,
    }));
  };

  const notifyStopped = (): void => {
    if (notificationSent) {
      return;
    }
    notificationSent = true;
    notifyRunStopped({
      userId: ws?.userId || null,
      provider: 'pi',
      sessionId: reportedSessionId(),
      sessionName: sessionSummary,
      stopReason: 'completed',
    });
  };

  const notifyFailed = (error: string): void => {
    if (notificationSent) {
      return;
    }
    notificationSent = true;
    notifyRunFailed({
      userId: ws?.userId || null,
      provider: 'pi',
      sessionId: reportedSessionId(),
      sessionName: sessionSummary,
      error,
    });
  };

  /**
   * A user message pi has just appended to the conversation. The first is
   * always the turn's own prompt, which the composer already shows and which
   * is therefore never echoed. Every later one is a message steered into the
   * turn: it goes out as a user row under the id the gateway steered it by,
   * which is how every attached tab learns it was read and the sender's
   * pending card is settled.
   */
  const onUserEcho = (message: Record<string, unknown>): void => {
    userEchoes += 1;
    if (userEchoes === 1) {
      return;
    }

    const parsedImages = parseImagesInputTag(readUserMessageText(message));
    const parsedFiles = parseFilesInputTag(parsedImages.text);
    ws.send(createNormalizedMessage({
      id: state.steeredMessageIds.shift(),
      kind: 'text',
      role: 'user',
      content: parsedFiles.text,
      images: parsedImages.attachments.length > 0 ? parsedImages.attachments : undefined,
      files: parsedFiles.attachments.length > 0 ? parsedFiles.attachments : undefined,
      sessionId: contentSessionId(),
      timestamp: typeof message.timestamp === 'number' ? new Date(message.timestamp).toISOString() : undefined,
      provider: 'pi',
    }));
  };

  /**
   * An extension dialog, offered to the user. It travels as a permission
   * request under `PI_DIALOG_TOOL_NAME`: the one channel that reaches every
   * attached tab, survives a refresh and raises a notification. The answer
   * comes back through `resolvePiDialog`. A run with nobody to ask declines
   * at once rather than block on an answer that cannot come.
   */
  const onDialog = (record: PiRpcRecord): boolean => {
    if (options.unattended) {
      return false;
    }

    const requestId = record.id as string;
    const input = readDialogInput(record);
    const dialog: PiPendingDialog = {
      requestId,
      appSessionId: sessionId ?? null,
      input,
      receivedAt: new Date(),
      respond: (response) => {
        state.client?.respond(response);
      },
      notify: (kind, reason) => {
        ws.send(createNormalizedMessage({
          kind,
          requestId,
          ...(reason ? { reason } : {}),
          sessionId: contentSessionId(),
          provider: 'pi',
        }));
      },
      forget: () => {
        state.pendingDialogs.delete(requestId);
      },
      timer: null,
    };
    pendingDialogs.set(requestId, dialog);
    state.pendingDialogs.add(requestId);
    ws.send(createNormalizedMessage({
      kind: 'permission_request',
      requestId,
      toolName: PI_DIALOG_TOOL_NAME,
      input,
      sessionId: contentSessionId(),
      provider: 'pi',
    }));
    notifyUserIfEnabled({
      userId: ws?.userId || null,
      event: notificationEvent({
        provider: 'pi',
        sessionId: sessionId || capturedSessionId || null,
        kind: 'action_required',
        code: 'agent.notification',
        meta: { message: input.title || input.message || 'A pi extension needs your answer', sessionName: sessionSummary },
        severity: 'warning',
        requiresUserAction: true,
        dedupeKey: `pi:dialog:${sessionId || capturedSessionId || 'none'}:${requestId}`,
      }),
    });

    if (typeof record.timeout === 'number' && record.timeout > 0) {
      dialog.timer = setTimeout(() => cancelPiDialog(requestId, 'timeout'), Math.max(record.timeout - DIALOG_TIMEOUT_LEAD_MS, 0));
      dialog.timer.unref?.();
    }
    return true;
  };

  // Registered before the resume model resolves so abort and steer can find
  // the run in that window and answer for it (see PiRunState).
  activeRuns.set(runKey, state);

  const previousTurn = sessionTurns.get(runKey) ?? Promise.resolve();
  let endTurn!: () => void;
  const turn = new Promise<void>((resolve) => {
    endTurn = resolve;
  });
  sessionTurns.set(runKey, turn);
  void turn.then(() => {
    if (sessionTurns.get(runKey) === turn) {
      sessionTurns.delete(runKey);
    }
  });

  try {
    const resolvedModel = await context.resolveResumeModel(sessionId ?? undefined, model);
    // Aborted while the model was still resolving: the gateway already sent
    // this run's terminal complete on the abort path, so spawn nothing and
    // stay silent.
    if (state.aborted) {
      return;
    }
    await previousTurn;
    if (state.aborted) {
      return;
    }

    // Attachment paths ride along as <images_input>/<files_input> blocks
    // appended to the prompt; the session history reader strips the tags
    // back out. Unlike the print-mode argv, the prompt travels as one JSON
    // record, so its line breaks survive on every platform.
    const prompt = appendFilesInputTag(
      appendImagesInputTag(command?.trim() || '', images),
      files,
    ).trim();

    const client = new PiRpcClient(buildPiArgs({ providerSessionId, model: resolvedModel }), {
      cwd: workingDir,
      env: process.env,
    });
    state.client = client;
    client.onRecord = (record) => handlePiRecord(record, {
      ws,
      sessionId: sessionId ?? null,
      getCapturedSessionId: () => capturedSessionId,
      setUsage: (usage) => {
        lastUsage = usage;
      },
      normalizeMessage: (raw, normalizedSessionId) => context.normalizeMessage(raw, normalizedSessionId),
      respond: (response) => client.respond(response),
      onUserEcho,
      onDialog,
      markSettled: () => {
        sawAgentSettled = true;
        // No turn can take a steer any more: one accepted now would sit in
        // pi's queue and be lost when the child shuts down.
        state.turnOpen = false;
        resolveSettled();
      },
    });
    // A child that exits before `agent_settled` — a crash, a CLI error, a
    // forced kill — must still release the run. Whether that is a failure is
    // decided once the run has settled.
    void client.exited.then((exit) => {
      exitInfo = exit;
      state.turnOpen = false;
      resolveSettled();
    });

    // `get_state` names the session before anything streams, for a resumed
    // session as much as a fresh one: pi mints the id when it opens the
    // session, not when the first message is written. RPC mode has no
    // session header to read it from.
    const sessionState = await client.request('get_state', {}, STARTUP_TIMEOUT_MS);
    if (sessionState && typeof sessionState === 'object' && 'sessionId' in sessionState && typeof sessionState.sessionId === 'string' && sessionState.sessionId) {
      registerSession(sessionState.sessionId);
    }
    if (state.aborted) {
      return;
    }

    if (prompt) {
      const accepted = await client.request<{ disposition?: unknown }>('prompt', { message: prompt });
      // `handled` means an extension command consumed the prompt: no run
      // started, so no `agent_settled` will ever come, and no turn can take
      // a steer.
      state.turnOpen = Boolean(accepted) && accepted?.disposition !== 'handled';
      if (state.turnOpen) {
        await settled;
      }
    }

    const tokenBudget = readPiTokenBudget(lastUsage);
    if (tokenBudget) {
      ws.send(createNormalizedMessage({
        kind: 'status',
        text: 'token_budget',
        tokenBudget,
        sessionId: reportedSessionId(),
        provider: 'pi',
      }));
    }

    if (state.aborted) {
      // The gateway sent this run's terminal complete at abort time and
      // sent no failure notification; an abort the user asked for is not a
      // failure. Only a child that had to be terminated is reported, so the
      // log shows the abort did not work as intended.
      if (hasSettled()) {
        return;
      }
      throw new AppError('pi did not report agent_settled after abort and was terminated.', {
        code: 'PI_ABORT_FORCED',
        details: { exit: readExit() },
      });
    }

    const exit = readExit();
    if (exit && !hasSettled()) {
      throw new AppError(
        `pi exited (code ${exit.code ?? 'null'}, signal ${exit.signal ?? 'null'}) before the run finished.${client.stderrTail.trim() ? ` Last stderr line: ${client.stderrTail.trim().split('\n').pop()}` : ''}`,
        { code: 'PI_RPC_CLOSED', details: { exitCode: exit.code } },
      );
    }

    sendComplete(0);
    notifyStopped();
  } catch (error) {
    if (state.aborted) {
      // An abort's consequences land here too: a command that was still
      // pending when the aborted child exited rejects with PI_RPC_CLOSED.
      // That is not a run failure, and the gateway already sent this run's
      // complete, so nothing is sent or notified. Only a child that was
      // started and then left without reporting agent_settled is passed up,
      // for the log: that is an abort that did not work as intended. A run
      // aborted before or without a child settles silently whatever else was
      // in flight, a failing model lookup included.
      if (!state.client || hasSettled()) {
        return;
      }
      throw error instanceof Error ? error : new Error(String(error));
    }

    const notInstalled = readErrorDetail(error, 'spawnCode') === 'ENOENT'
      && !(await context.isProviderInstalled());
    if (notInstalled) {
      const message = 'Pi CLI is not installed. Install it from https://pi.dev/';
      ws.send(createNormalizedMessage({ kind: 'error', content: message, sessionId: reportedSessionId(), provider: 'pi' }));
      sendComplete(1);
      notifyFailed(message);
      throw new AppError(message, { code: 'PROVIDER_NOT_INSTALLED' });
    }

    const errorContent = describeError(error);
    console.error('[Pi] Run failed:', errorContent);
    ws.send(createNormalizedMessage({ kind: 'error', content: errorContent, sessionId: reportedSessionId(), provider: 'pi' }));
    const exitCode = readErrorDetail(error, 'exitCode');
    sendComplete(typeof exitCode === 'number' ? exitCode : 1);
    notifyFailed(errorContent);
    throw error;
  } finally {
    if (state.abortTimer) {
      clearTimeout(state.abortTimer);
    }
    // An extension that is still waiting is let go before the child shuts
    // down, and every tab stops showing a prompt nobody can answer any more.
    for (const requestId of [...state.pendingDialogs]) {
      cancelPiDialog(requestId, state.aborted ? 'aborted' : 'run ended');
    }
    const client = state.client;
    if (client) {
      // Bounded by the client: stdin EOF, then SIGTERM, then SIGKILL. Awaiting
      // it is what keeps the next run on this session from overlapping this
      // one's child (see sessionTurns).
      await client.end();
    }
    if (activeRuns.get(runKey) === state) {
      activeRuns.delete(runKey);
    }
    if (capturedSessionId && activeRuns.get(capturedSessionId) === state) {
      activeRuns.delete(capturedSessionId);
    }
    endTurn();
  }
}

/**
 * Aborts the run registered for `sessionId`.
 *
 * Returns at once: the gateway emits the run's terminal complete as soon as
 * this answers, so nothing here may wait for the agent to stop. The run
 * itself settles when pi reports `agent_settled`, or is terminated after
 * `ABORT_SETTLE_GRACE_MS`. Answers true for as long as the run is settling,
 * so a repeated abort is harmless; false only when no run is registered.
 *
 * Queued steering messages are cleared first: an abort on its own stops the
 * current turn and then carries on with whatever was queued, which is not
 * what a stop button means. The cleared messages were steered, so no
 * transcript row ever claimed them.
 *
 * Consumer: `piRuntime` (the provider registry) and the runtime tests.
 */
export function abortPiSession(sessionId: string): boolean {
  const state = activeRuns.get(sessionId);
  if (!state) {
    return false;
  }

  state.aborted = true;
  state.turnOpen = false;
  const client = state.client;
  if (!client) {
    // Still resolving the resume model: flagging the state is the whole
    // contract, since the run path checks the flag before it spawns.
    return true;
  }

  // A dialog the extension is blocked on is dismissed first, so the turn it
  // holds up can wind down with the rest.
  for (const requestId of [...state.pendingDialogs]) {
    cancelPiDialog(requestId, 'aborted');
  }

  // Fire and forget. The answers come once pi is idle, which may be a while
  // if a tool is slow to stop; the run does not depend on them. Commands are
  // handled in the order written, so the queue is cleared before the abort.
  client.request('clear_queue', {}, ABORT_SETTLE_GRACE_MS * 4).catch(() => {});
  client.request('abort', {}, ABORT_SETTLE_GRACE_MS * 4).catch(() => {});
  if (state.abortTimer) {
    clearTimeout(state.abortTimer);
  }
  state.abortTimer = setTimeout(() => client.kill('SIGTERM'), ABORT_SETTLE_GRACE_MS);
  state.abortTimer.unref?.();
  return true;
}

/**
 * Whether a run is registered for `sessionId`, including one that is still
 * resolving its model or still settling after an abort.
 *
 * Consumer: the runtime tests.
 */
export function isPiSessionActive(sessionId: string): boolean {
  return activeRuns.has(sessionId);
}

/**
 * Delivers a user message into the session's running turn (pi's `steer`).
 *
 * pi reads a steered message at its next tool-call boundary and echoes it on
 * the run's stream as a user message, which the run turns into a transcript
 * row under `options.messageId`. Resolves false — and sends nothing — when
 * no turn can take the message: no run, the prompt not accepted yet, the
 * turn settled, or the run aborted. The gateway then sends it as an ordinary
 * new turn, so nothing typed is lost to the race. An extension command is
 * refused as well: pi's `steer` does not take them, `prompt` does.
 *
 * Consumer: `piRuntime` (the provider registry).
 */
export async function steerPiSession(sessionId: string, command: string, options: AnyRecord = {}): Promise<boolean> {
  const state = activeRuns.get(sessionId);
  const client = state?.client;
  if (!state || !client || state.aborted || !state.turnOpen) {
    return false;
  }

  const message = appendFilesInputTag(
    appendImagesInputTag(typeof command === 'string' ? command.trim() : '', options.images),
    options.files,
  ).trim();
  if (!message || message.startsWith('/')) {
    return false;
  }

  const messageId = typeof options.messageId === 'string' && options.messageId ? options.messageId : randomUUID();
  try {
    await client.request('steer', { message });
  } catch {
    // Refused, timed out, or the child left between the check and the
    // answer: whatever the turn's state now, it cannot take the message.
    return false;
  }
  // `queued` and `handled` both mean pi took the message; only a `handled`
  // one (consumed by an extension's input handler) is never echoed.
  state.steeredMessageIds.push(messageId);
  return true;
}

/**
 * The only tool a side question may use: look, never touch. `-t` with a
 * plain list replaces pi's defaults, so bash/edit/write and every extension
 * tool stay off — the read-only restriction Claude buys with `tools:` rides
 * on the CLI's own allowlist here.
 */
const PI_SIDE_QUESTION_TOOLS = 'read';

/**
 * A short instruction appended to pi's own system prompt so the fork knows it
 * is answering a side question, not continuing the conversation. Mirrors the
 * Claude BTW append verbatim.
 */
const PI_SIDE_QUESTION_SYSTEM_PROMPT_APPEND =
  'This is a side question asked apart from the ongoing conversation, on a read-only '
  + 'copy of it. Do not use any tool that changes anything. Answer briefly, in the '
  + 'language the question was asked in.';

/**
 * Builds the `pi -p --mode json --fork …` argument vector for one side
 * question. Verified against pi 1.4:
 * - `--fork <id>` copies the provider session's transcript into a fresh
 *   session, so the main conversation's file is never appended to;
 * - `--no-mcp` keeps the fork from starting the user's MCP servers (the
 *   isolation Claude's strictMcpConfig buys);
 * - `-t read` is the read-only allowlist above.
 *
 * Exported for tests only.
 */
export function buildPiSideQuestionArgs({
  providerSessionId,
  model,
  question,
}: {
  providerSessionId?: string | null;
  model?: string | null;
  question: string;
}): string[] {
  const args = ['-p', '--mode', 'json'];
  if (providerSessionId) {
    args.push('--fork', providerSessionId);
  }
  if (model) {
    args.push('--model', model);
  }
  args.push('--no-mcp', '-t', PI_SIDE_QUESTION_TOOLS);
  args.push('--append-system-prompt', PI_SIDE_QUESTION_SYSTEM_PROMPT_APPEND);
  args.push('--', flattenPromptForWindowsShell(question));
  return args;
}

/**
 * Answers one side question on a read-only fork of the session's pi
 * transcript (or a fresh session when the app session has no provider id
 * yet, the same fallback Claude's fork path takes).
 *
 * Deliberately shares nothing with a main run's machinery: no ws writer, no
 * entry in the main run table (its keys are main-run session ids), no run
 * lifecycle notifications — the side-questions service owns the events. A
 * dismiss kills the child through `request.signal`; the service races that
 * abort on its side, so the outcome resolved here after a kill is discarded.
 * Never rejects: every failure comes back as an `error` outcome.
 */
async function askPiSideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
): Promise<SideQuestionOutcome> {
  const { providerSessionId, projectPath, question, model, signal } = request;
  const workingDir = projectPath || process.cwd();
  const args = buildPiSideQuestionArgs({ providerSessionId, model, question });

  return new Promise<SideQuestionOutcome>((resolve) => {
    let answer = '';
    let streamError: string | null = null;
    let settled = false;
    let stdoutLineBuffer = '';
    const stdoutDecoder = new StringDecoder('utf8');

    const settle = (outcome: SideQuestionOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(outcome);
    };

    const onAbort = (): void => {
      child?.kill('SIGTERM');
    };
    if (signal.aborted) {
      settle({ status: 'error', error: 'aborted', answer: '' });
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    const child = spawnFunction('pi', args, {
      cwd: workingDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    }) as PiProcessHandle;
    child.stdin?.end();

    /**
     * One parsed stdout line. Only the assistant text channel and pi's error
     * signals matter here; everything else (session header, tool activity,
     * turn bookkeeping) belongs to the fork, not the answer.
     */
    const processLine = (line: string): void => {
      if (!line.trim()) {
        return;
      }
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return; // pi's own stdout warnings are not part of the answer
      }
      const record = readObjectRecord(event);
      if (!record) {
        return;
      }

      if (record.type === 'message_update') {
        const update = readObjectRecord(record.assistantMessageEvent);
        if (update?.type === 'text_delta' && typeof update.delta === 'string' && update.delta.length > 0) {
          sink.delta(update.delta);
          answer += update.delta;
        }
        return;
      }

      // pi exits 0 even when the model call failed; the error only shows up
      // as stopReason/errorMessage on the assistant message.
      if (record.type === 'message_end') {
        const message = readObjectRecord(record.message);
        if (message?.stopReason === 'error') {
          streamError = typeof message.errorMessage === 'string' && message.errorMessage
            ? message.errorMessage
            : 'Pi failed to answer the side question.';
        }
        return;
      }

      if (record.type === 'extension_error') {
        streamError = typeof record.error === 'string' && record.error
          ? record.error
          : typeof record.errorMessage === 'string' && record.errorMessage
            ? record.errorMessage
            : streamError;
      }
    };

    child.stdout?.on('data', (data: Buffer) => {
      stdoutLineBuffer += stdoutDecoder.write(data);
      const completeLines = stdoutLineBuffer.split(/\r?\n/);
      stdoutLineBuffer = completeLines.pop() || '';
      completeLines.forEach((line) => processLine(line.trim()));
    });

    // stderr stays unparsed: a side question has no chat surface to stream
    // diagnostics onto, and close/error below already carry the exit story.
    child.on('close', (code: number | null) => {
      stdoutLineBuffer += stdoutDecoder.end();
      if (stdoutLineBuffer.trim()) {
        processLine(stdoutLineBuffer.trim());
      }

      if (signal.aborted) {
        settle({ status: 'error', error: 'aborted', answer });
        return;
      }
      if (streamError) {
        settle({ status: 'error', error: streamError, answer });
        return;
      }
      if (code !== 0) {
        settle({ status: 'error', error: code === null ? 'pi process was terminated' : `pi exited with code ${code}`, answer });
        return;
      }
      if (answer.length > 0) {
        settle({ status: 'done', answer });
        return;
      }
      settle({ status: 'error', error: 'Pi returned no answer.', answer: '' });
    });

    child.on('error', (error: Error) => {
      settle({ status: 'error', error: error.message, answer });
    });
  });
}

/**
 * Live execution facet of the pi provider: starts a `pi --mode rpc` child per
 * run, stops it through the protocol, and steers messages into a running
 * turn through the same channel. Side questions stay one-shot forks.
 *
 * Consumer: `pi.provider.ts`, which registers it on the provider registry.
 */
export const piRuntime = {
  run: runPiSession,
  abort: abortPiSession,
  steer: steerPiSession,
  askSideQuestion: askPiSideQuestion,
  permissions: {
    resolve: resolvePiDialog,
    listPending: listPendingPiDialogs,
  },
};
