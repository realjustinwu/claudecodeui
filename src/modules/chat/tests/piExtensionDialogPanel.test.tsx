import assert from 'node:assert/strict';

import { fireEvent, render } from '@testing-library/react';
import { test } from 'vitest';

import '@/modules/i18n';
import type { PendingPermissionRequest } from '@/shared/types';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';

/**
 * A pi extension's question to the user (pi's `extension_ui_request`) arrives as a
 * `PiExtensionDialog` permission request. The banner draws it by its method — a yes/no
 * confirmation, a choice of options, a line of text, or text to edit — and answers with a
 * permission decision: an approval carries the chosen option or the typed text, a dismissal
 * cancels the dialog. It is never drawn as a tool approval.
 */

type Decision = { ids: string | string[]; decision: Record<string, unknown> };

// Element checks compare booleans: a failing `assert.equal(element, null)` makes
// node:assert print the jsdom element, whose object graph exhausts memory.
const renderBanner = (request: PendingPermissionRequest) => {
  const decisions: Decision[] = [];
  const view = render(
    <PermissionRequestsBanner
      pendingPermissionRequests={[request]}
      providerLabel="pi"
      handlePermissionDecision={(ids, decision) => decisions.push({ ids, decision })}
      handleGrantToolPermission={() => ({ success: true })}
    />,
  );
  return { ...view, decisions };
};

const confirmRequest: PendingPermissionRequest = {
  requestId: 'pi_1',
  toolName: 'PiExtensionDialog',
  input: { method: 'confirm', title: 'Run the dangerous step?', message: 'It cannot be undone.' },
};

test('a confirmation is drawn as a question, not as a tool approval, and answered yes or no', () => {
  const { getByText, queryByText, decisions, getByRole } = renderBanner(confirmRequest);

  assert.ok(getByText('Run the dangerous step?'));
  assert.ok(getByText('It cannot be undone.'));
  assert.ok(getByText('pi needs your answer'));
  assert.equal(queryByText('Permission required') === null, true);
  assert.equal(queryByText('Allow once') === null, true);

  fireEvent.click(getByRole('button', { name: 'Confirm' }));
  fireEvent.click(getByRole('button', { name: 'Cancel' }));
  assert.deepEqual(decisions, [
    { ids: 'pi_1', decision: { allow: true } },
    { ids: 'pi_1', decision: { allow: false } },
  ]);
});

test('a select is drawn as its options, and the one picked is the answer', () => {
  const { getByText, getByRole, queryByText, decisions } = renderBanner({
    requestId: 'pi_2',
    toolName: 'PiExtensionDialog',
    input: { method: 'select', title: 'Which branch?', options: ['main', 'develop'] },
  });

  assert.ok(getByText('Which branch?'));
  assert.ok(getByText('main'));
  assert.ok(getByText('develop'));
  // An option is the whole answer: there is nothing to submit.
  assert.equal(queryByText('Submit') === null, true);

  fireEvent.click(getByRole('button', { name: 'develop' }));
  fireEvent.click(getByRole('button', { name: 'Cancel' }));
  assert.deepEqual(decisions, [
    { ids: 'pi_2', decision: { allow: true, updatedInput: { value: 'develop' } } },
    { ids: 'pi_2', decision: { allow: false } },
  ]);
});

test('an input takes a line of text, submitted with the button or Enter', () => {
  const { getByPlaceholderText, getByRole, decisions } = renderBanner({
    requestId: 'pi_3',
    toolName: 'PiExtensionDialog',
    input: { method: 'input', title: 'Name the branch', placeholder: 'feature/…' },
  });

  const field = getByPlaceholderText('feature/…');
  fireEvent.change(field, { target: { value: 'feature/pi-dialog' } });
  fireEvent.click(getByRole('button', { name: 'Submit' }));
  assert.deepEqual(decisions, [{ ids: 'pi_3', decision: { allow: true, updatedInput: { value: 'feature/pi-dialog' } } }]);

  fireEvent.change(field, { target: { value: 'renamed' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  assert.deepEqual(decisions[1], { ids: 'pi_3', decision: { allow: true, updatedInput: { value: 'renamed' } } });
});

test('an editor starts from the prefilled text and keeps Enter for newlines', () => {
  const { getByLabelText, getByRole, decisions } = renderBanner({
    requestId: 'pi_4',
    toolName: 'PiExtensionDialog',
    input: { method: 'editor', title: 'Edit some text', prefill: 'Line 1\nLine 2' },
  });

  const editor = getByLabelText('Edit some text') as HTMLTextAreaElement;
  assert.equal(editor.value, 'Line 1\nLine 2');

  fireEvent.change(editor, { target: { value: 'Line 1\nLine 2 edited' } });
  // Enter alone is a newline in the editor; only with the modifier does it submit.
  fireEvent.keyDown(editor, { key: 'Enter' });
  assert.deepEqual(decisions, []);

  fireEvent.keyDown(editor, { key: 'Enter', metaKey: true });
  assert.deepEqual(decisions, [{ ids: 'pi_4', decision: { allow: true, updatedInput: { value: 'Line 1\nLine 2 edited' } } }]);
  assert.ok(getByRole('button', { name: 'Cancel' }));
});

test('a request of an unknown shape is drawn as a plain confirmation', () => {
  const { getByText, getByRole, queryByText, decisions } = renderBanner({
    requestId: 'pi_5',
    toolName: 'PiExtensionDialog',
    input: { method: 'something-new' },
  });

  assert.ok(getByText('A question from a pi extension'));
  assert.equal(queryByText('Submit') === null, true);
  fireEvent.click(getByRole('button', { name: 'Confirm' }));
  assert.deepEqual(decisions, [{ ids: 'pi_5', decision: { allow: true } }]);
});
