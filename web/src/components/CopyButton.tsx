import { useState } from 'react';
import { Icon } from './Icon';

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  return (
    <button
      type="button"
      className="btn btn-small"
      onClick={() =>
        // navigator.clipboard is undefined outside secure contexts, hence the wrapper.
        Promise.resolve()
          .then(() => navigator.clipboard.writeText(text))
          .then(() => setState('copied'))
          .catch(() => setState('failed'))
      }
    >
      <Icon name="copy" /> {state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed: select the text' : label}
    </button>
  );
}
