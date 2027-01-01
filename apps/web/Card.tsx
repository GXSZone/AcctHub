import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import type { Props, Text } from './fields';
import { api, issue } from './shop';

const code = z.object({ code: z.string() });
function Secret({ value, t, id }: { value: string; t: Text; id?: string }) {
  const [status, setStatus] = useState<'copyCode' | 'manual' | 'copied'>('copyCode');
  return (
    <div className="secret">
      <code id={id}>{value}</code>
      <button
        className="plain"
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setStatus('copied');
          } catch {
            setStatus('manual');
          }
        }}
      >
        {t[status]}
      </button>
    </div>
  );
}
export function Card({ session, t, id }: Props & { id: string }) {
  const show = useMutation({ mutationFn: () => api(code, session, `/orders/${id}/card`) });
  return (
    <div>
      {show.data && <Secret t={t} value={show.data.code} />}
      {show.error && <p role="alert">{t[issue(show.error)]}</p>}
      <button
        type="button"
        disabled={show.isPending}
        onClick={() => (show.data ? show.reset() : show.mutate())}
      >
        {show.data ? t.hide : t.reveal}
      </button>
    </div>
  );
}
