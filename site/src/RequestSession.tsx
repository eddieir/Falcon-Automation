import {Button} from '@astryxdesign/core/Button';
import {ISSUE_FORM} from './issue';

// Markup only; src/entries/install.js runs it. Without JavaScript the button is a link to the form.
export default function RequestSession() {
  return (
    <>
      <Button label="Request a session" variant="secondary" size="lg" href={ISSUE_FORM} data-ask="" />
      <dialog id="ask" className="ask" aria-labelledby="ask-title">
        <h2 id="ask-title">Request a session</h2>
        <p>This becomes a public GitHub issue. Leave out passwords, internal URLs and customer data.</p>
        <label>App or stack
          <input name="app" maxLength={100} />
        </label>
        <label>What keeps breaking
          <textarea name="problem" rows={4} maxLength={1500} />
        </label>
        <p className="ask-link">Your filled-in issue link: <a id="ask-url" href={ISSUE_FORM} target="_blank" rel="noopener noreferrer">{ISSUE_FORM}</a></p>
        <div className="ask-actions">
          <button type="button" id="ask-go" className="ask-go">Create issue on GitHub</button>
          <button type="button" id="ask-close">Close</button>
        </div>
      </dialog>
    </>
  );
}
