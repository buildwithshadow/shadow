import { useRef, useState } from 'react';

interface ShareLinkProps {
  id: string;
  label: string;
  link: string;
  purpose: 'line' | 'invitation';
  hint?: string;
}

export function FundingShareLink(props: ShareLinkProps) {
  // A late clipboard response must not label a different wallet or line as copied.
  return <ShareField key={props.link} {...props} />;
}

function ShareField({ id, label, link, purpose, hint }: ShareLinkProps) {
  const input = useRef<HTMLInputElement>(null);
  const writing = useRef(false);
  const [status, setStatus] = useState<'idle' | 'copying' | 'copied' | 'manual'>('idle');

  async function copy(button: HTMLButtonElement) {
    const field = input.current;
    if (!field || writing.current) return;
    writing.current = true;
    setStatus('copying');
    try {
      await navigator.clipboard.writeText(link);
      if (field === input.current) setStatus('copied');
    } catch {
      if (field !== input.current) return;
      // If the user moved on while the browser was asking, leave focus alone.
      if (document.activeElement === button || document.activeElement === document.body) {
        field.focus();
        field.select();
      }
      setStatus('manual');
    } finally {
      writing.current = false;
    }
  }

  return <div className="fundingField fundingShare">
    <label htmlFor={id}>{label}</label>
    <div className="fundingShareRow">
      <input ref={input} id={id} readOnly value={link} aria-describedby={hint ? id + '-hint' : undefined} />
      <button type="button" aria-disabled={status === 'copying'} onClick={event => void copy(event.currentTarget)}>
        {purpose === 'line' ? 'Copy line link' : 'Copy invitation link'}
      </button>
    </div>
    <small role="status" data-copied={status === 'copied'}>{status === 'copying' ? 'Copying…'
      : status === 'manual' ? 'Copy the link from the field above.'
      : status === 'copied' ? (purpose === 'line' ? 'Line link copied.' : 'Invitation link copied.') : ''}</small>
    {hint && <small id={id + '-hint'}>{hint}</small>}
  </div>;
}
