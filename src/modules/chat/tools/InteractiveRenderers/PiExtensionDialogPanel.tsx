import React, { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { PermissionPanelProps } from '@/shared/types';

/**
 * What a pi extension asked, as the pi runtime forwards it from pi's
 * `extension_ui_request` record: a yes/no confirmation, a choice of options,
 * a line of text, or multi-line text to edit.
 */
type PiDialogInput = {
  method: string;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
};

const DIALOG_METHODS = ['confirm', 'select', 'input', 'editor'] as const;

type PiDialogMethod = (typeof DIALOG_METHODS)[number];

type PiDialog = {
  method: PiDialogMethod;
  title?: string;
  message?: string;
  options: string[];
  placeholder?: string;
  prefill?: string;
};

/**
 * Reads the dialog out of the request. A request whose shape is not one this
 * panel knows is drawn as a plain confirmation, so the user can still say no
 * and the extension is never left waiting.
 */
const readDialog = (value: unknown): PiDialog => {
  const input: Partial<PiDialogInput> = value && typeof value === 'object' ? value as PiDialogInput : {};
  const text = (field: unknown) => (typeof field === 'string' ? field : undefined);
  return {
    method: DIALOG_METHODS.find((candidate) => candidate === input.method) ?? 'confirm',
    title: text(input.title),
    message: text(input.message),
    options: Array.isArray(input.options) ? input.options.filter((option) => typeof option === 'string') : [],
    placeholder: text(input.placeholder),
    prefill: text(input.prefill),
  };
};

const secondaryButton = 'rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-gray-600 transition-all duration-150 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700/60';
const primaryButton = 'rounded-lg bg-blue-600 px-3 py-1.5 text-[11px] font-medium text-white transition-all duration-150 hover:bg-blue-700';
const textField = 'w-full rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-[12px] text-gray-900 placeholder:text-gray-400 focus:border-blue-400 focus:outline-none dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100';

/**
 * Registered by chat's PermissionRequestsBanner as the permission panel for
 * `PiExtensionDialog` requests, so the user answers a pi extension's question
 * inline instead of the extension being told that nobody was asked.
 *
 * The answer is a permission decision: an approval carries the chosen option
 * or the typed text as `updatedInput.value`, and a dismissal cancels the
 * dialog, which the extension sees as a dismissal.
 */
export const PiExtensionDialogPanel: React.FC<PermissionPanelProps> = ({ request, agentLabel, onDecision }) => {
  const { t } = useTranslation();
  const dialog = readDialog(request.input);
  const needsText = dialog.method === 'input' || dialog.method === 'editor';
  const title = dialog.title || t('chat:piDialog.untitled', { defaultValue: 'A question from a pi extension' });

  // The typed answer, kept here until it is submitted: the decision carries it in one piece,
  // and the field has to start from the text the extension prefilled.
  const [text, setText] = useState(dialog.prefill ?? '');

  const confirm = useCallback(() => onDecision(request.requestId, { allow: true }), [onDecision, request.requestId]);
  const dismiss = useCallback(() => onDecision(request.requestId, { allow: false }), [onDecision, request.requestId]);
  const choose = useCallback(
    (value: string) => onDecision(request.requestId, { allow: true, updatedInput: { value } }),
    [onDecision, request.requestId],
  );

  return (
    <div className="w-full">
      <div className="relative overflow-hidden rounded-2xl border border-gray-200/80 bg-white shadow-lg dark:border-gray-700/50 dark:bg-gray-800/90 dark:shadow-2xl">
        <div className="absolute left-0 right-0 top-0 h-[2px] bg-gradient-to-r from-blue-500 via-cyan-400 to-teal-400" />

        <div className="px-4 pb-3 pt-3.5">
          <span className="mb-1.5 block text-[10px] font-medium uppercase tracking-wide text-gray-400 dark:text-gray-500">
            {t('chat:piDialog.needsAnswer', { agent: agentLabel || 'pi', defaultValue: '{{agent}} needs your answer' })}
          </span>
          <p className="text-[14px] font-medium leading-snug text-gray-900 dark:text-gray-100">{title}</p>
          {dialog.message && (
            <p className="mt-1 text-[12px] leading-snug text-gray-600 dark:text-gray-300">{dialog.message}</p>
          )}

          {dialog.method === 'select' && (
            <div className="mt-3 flex flex-col gap-1.5">
              {dialog.options.map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => choose(option)}
                  className="rounded-lg border border-gray-200 px-3 py-1.5 text-left text-[12px] text-gray-800 transition-all duration-150 hover:border-blue-300 hover:bg-blue-50 dark:border-gray-600 dark:text-gray-100 dark:hover:border-blue-500 dark:hover:bg-blue-500/10"
                >
                  {option}
                </button>
              ))}
            </div>
          )}

          {dialog.method === 'input' && (
            <input
              type="text"
              value={text}
              placeholder={dialog.placeholder}
              aria-label={title}
              onChange={(event) => setText(event.target.value)}
              // Enter submits a one-line answer; the textarea below keeps Enter for newlines.
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  choose(text);
                }
              }}
              className={`${textField} mt-3`}
              autoFocus
            />
          )}

          {dialog.method === 'editor' && (
            <textarea
              value={text}
              aria-label={title}
              rows={6}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  choose(text);
                }
              }}
              className={`${textField} mt-3 resize-y font-mono`}
              autoFocus
            />
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-1.5 border-t border-gray-100 bg-gray-50/50 px-4 py-2 dark:border-gray-700/50 dark:bg-gray-800/50">
          <button type="button" onClick={dismiss} className={secondaryButton}>
            {t('chat:piDialog.cancel', { defaultValue: 'Cancel' })}
          </button>
          {dialog.method === 'confirm' && (
            <button type="button" onClick={confirm} className={primaryButton}>
              {t('chat:piDialog.confirm', { defaultValue: 'Confirm' })}
            </button>
          )}
          {needsText && (
            <button type="button" onClick={() => choose(text)} className={primaryButton}>
              {t('chat:piDialog.submit', { defaultValue: 'Submit' })}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
