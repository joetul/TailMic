// "Send text": the same card on the client page and in the PC window. What you
// type on one computer appears on the other, where one click copies it.
// The text is only ever shown as text: it is never run, opened or put on the
// clipboard by itself, and neither page stores it.

/** The longest text that can be sent, in characters (the server checks it too). */
export const MAX_TEXT = 10000;

/**
 * Bring the card to life. `send(text)` must deliver the text, or throw an error
 * with a message for the user. Returns show({ text, from }), for text that arrives.
 */
export function setupText(send) {
  const $ = (id) => document.getElementById(id);
  const input = $('textIn');
  const sendButton = $('textSend');
  const msg = $('textMsg');
  const got = $('textGot');
  const out = $('textOut');

  const say = (text, kind = '') => {
    msg.textContent = text;
    msg.classList.toggle('err', kind === 'bad');
    msg.classList.toggle('good', kind === 'ok');
  };

  sendButton.addEventListener('click', async () => {
    const text = input.value;
    if (!text.trim()) return say('Type or paste some text first.');
    if (text.length > MAX_TEXT) return say(`That is too long: ${text.length} characters, and at most ${MAX_TEXT} can be sent at once.`, 'bad');
    sendButton.disabled = true;
    say('Sending...');
    try {
      await send(text);
      if (input.value === text) input.value = ''; // (keep what was typed meanwhile)
      say('Sent.', 'ok');
    } catch (e) {
      say(e.message || String(e), 'bad'); // the text stays, to try again
    } finally {
      sendButton.disabled = false;
    }
  });

  $('textCopy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(out.value);
      say('Copied.', 'ok');
    } catch {
      out.focus();
      out.select();
      say('The browser did not allow copying. The text is selected: press Ctrl+C (Cmd+C on a Mac).');
    }
  });

  $('textClear').addEventListener('click', () => {
    out.value = '';
    got.classList.add('hidden');
    say('');
  });

  return ({ text, from }) => {
    out.value = text;
    $('textFrom').textContent = `Received from ${from} at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    got.classList.remove('hidden');
    say('');
  };
}
