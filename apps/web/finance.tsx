import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { askDecision } from './decision';
import { Notice, type Props, post } from './fields';
import { Rate } from './Rate';
import { api, issue, ok } from './shop';

const cents = z.string().regex(/^-?\d+$/);
const account = z.object({
  guest: z.boolean(),
  suspended: z.boolean(),
  rate: z.number(),
  version: z.number(),
  email: z.string(),
  parent: z.string().nullable(),
  bps: z.number(),
  role: z.enum(['agent', 'admin', 'member']),
});
const price = (n: string) => `¥${formatCny(BigInt(n))}`;
type User = z.infer<typeof account>;
function Promote({ session, t, email }: Props & { email: string }) {
  const client = useQueryClient();
  const grant = useMutation({
    mutationFn: () => api(ok, session, '/agents', post({ email })),
    onSuccess: () => client.invalidateQueries({ queryKey: ['finance'] }),
  });
  return (
    <>
      <button
        className="plain"
        type="button"
        disabled={grant.isPending}
        onClick={async () => {
          if (await askDecision(`${t.promote} · ${email}?`)) grant.mutate();
        }}
      >
        {t.promote}
      </button>
      <Notice result={grant} t={t} />
    </>
  );
}
function Relation({ session, t, user, agents }: Props & { user: User; agents: User[] }) {
  const client = useQueryClient();
  const update = useMutation({
    mutationFn: (data: FormData) =>
      api(
        ok,
        session,
        '/finance/relations',
        post({ email: user.email, parent: data.get('parent') || null, bps: Number(data.get('bps')) })
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: ['finance'] }),
  });
  return (
    <details>
      <summary>
        {user.email} · {t[user.role]} · {user.bps / 100}%
      </summary>

      {user.role === 'agent' && !user.suspended && (
        <Rate t={t} session={session} version={user.version} email={user.email} rate={user.rate} />
      )}
      {user.role === 'member' && !user.suspended && !user.guest && (
        <Promote t={t} session={session} email={user.email} />
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          update.mutate(new FormData(e.currentTarget));
        }}
      >
        <label>
          {t.parent}
          <select name="parent" defaultValue={user.parent ?? ''}>
            <option value="">{t.none}</option>
            {agents
              .filter((a) => a.email !== user.email)
              .map((a) => (
                <option key={a.email}>{a.email}</option>
              ))}
          </select>
        </label>
        <label>
          {t.bps}
          <input type="number" name="bps" min={0} max={10000} defaultValue={user.bps} required />
        </label>
        <Notice result={update} t={t} />
        <button disabled={update.isPending} type="submit">
          {t.save}
        </button>
      </form>
    </details>
  );
}

export function Relations({ t, session }: Props) {
  const query = useQuery({
    queryKey: ['finance'],
    queryFn: ({ signal }) => api(z.object({ accounts: z.array(account) }), session, '/finance', { signal }),
  });
  if (query.error)
    return (
      <p role="alert">
        {t[issue(query.error)]}{' '}
        <button type="button" onClick={() => void query.refetch()}>
          {t.retry}
        </button>
      </p>
    );
  if (!query.data) return <p role="status">{t.busy}</p>;
  const accounts = query.data.accounts.filter((a) => !a.guest && a.role !== 'admin');
  const agents = accounts.filter((a) => a.role === 'agent' && !a.suspended);
  return (
    <section>
      <h2>{t.relations}</h2>
      {!accounts.length && <p>{t.empty}</p>}
      {accounts.map((row) => (
        <Relation key={row.email} session={session} t={t} user={row} agents={agents} />
      ))}
    </section>
  );
}
const pageSchema = z.object({
  lines: z.array(z.object({ event: z.string(), at: z.string(), delta: cents })),
  next: z.string().nullable(),
});
export function Wallet({ t, session }: Props) {
  const [history, setHistory] = useState<string[]>([]);
  const before = history.at(-1);
  const page = useQuery({
    queryKey: ['wallet', before],
    queryFn: ({ signal }) =>
      api(
        pageSchema,
        session,
        before ? `/finance/wallet?before=${encodeURIComponent(before)}` : '/finance/wallet',
        {
          signal,
        }
      ),
  });
  if (page.error)
    return (
      <p role="alert">
        {t[issue(page.error)]}
        <button type="button" onClick={() => page.refetch()}>
          {t.retry}
        </button>
      </p>
    );
  if (!page.data) return <p>{t.busy}</p>;
  const { lines, next } = page.data;
  return (
    <>
      <h2>{t.balanceLog}</h2>
      {!lines.length && <small>{t.empty}</small>}
      {lines.map((line) => (
        <article key={line.event} className="between order">
          <div>
            <small>{new Date(line.at).toLocaleString(document.documentElement.lang)}</small>
            <code>{line.event}</code>
          </div>
          <b>{price(line.delta)}</b>
        </article>
      ))}
      <div className="buttons">
        <button type="button" disabled={!before} onClick={() => setHistory(history.slice(0, -1))}>
          {t.previous}
        </button>
        <button type="button" disabled={!next} onClick={() => next && setHistory([...history, next])}>
          {t.next}
        </button>
      </div>
    </>
  );
}
