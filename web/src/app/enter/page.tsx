//
// Copyright 2026 Kealu Inc. All rights reserved.
// Licensed under the Kealu Vector License v1.0 — PATENT PENDING
//

'use client';

/**
 * Pilot entry page. A centre hands out a link ending in `#<code>`. This page reads the code
 * from the fragment, removes it from the address bar at once, posts it in the body of
 * POST /api/session/enter, and sends the applicant to the app on success.
 * The code is never written to a URL, storage or a log.
 */

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useLanguage } from '@/contexts/language-context';
import { messages, t } from '@/i18n';
import { codeFromHash, hasProgress, submitCode, type EntryOutcome } from '@/lib/entry-code';

type View = 'working' | 'invalid' | 'wait' | 'unavailable' | 'signed_in';

export default function EnterPage() {
  const { locale } = useLanguage();
  const msgs = messages[locale];
  const router = useRouter();
  const [view, setView] = useState<View>('working');
  const [waitS, setWaitS] = useState(10);
  // The code lives in memory only. Strict Mode runs the effect twice, so the first run's
  // code is kept and the second run does not read the (already stripped) address again.
  const codeRef = useRef<string | null>(null);
  const started = useRef(false);

  const finish = (out: EntryOutcome) => {
    if (out.kind === 'entered') window.location.replace('/');
    else {
      if (out.kind === 'wait') setWaitS(out.retryAfterS);
      setView(out.kind);
    }
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const code = codeFromHash(window.location.hash);
    // Drop the fragment before anything else can copy or share the address. The router
    // keeps its own copy of the URL and writes it back on each update, so it must be the
    // one to drop it; the replaceState call clears the bar at once, before the router acts.
    window.history.replaceState(null, '', window.location.pathname);
    router.replace(window.location.pathname, { scroll: false });
    if (!code) {
      setView('invalid');
      return;
    }
    codeRef.current = code;
    void hasProgress().then(async (state) => {
      if (state === 'progress') setView('signed_in');
      else if (state === 'unknown') setView('unavailable');
      else finish(await submitCode(code));
    });
  }, [router]);

  const startOver = () => {
    const code = codeRef.current;
    if (!code) return;
    setView('working');
    void submitCode(code).then(finish);
  };

  const text =
    view === 'working' ? 'enter_working'
    : view === 'invalid' ? 'enter_invalid'
    : view === 'wait' ? 'enter_wait'
    : view === 'signed_in' ? 'enter_signed_in'
    : 'enter_unavailable';

  return (
    <main className="mx-auto max-w-md p-8 text-slate-100">
      <h1 className="text-xl font-semibold">{t(msgs, 'page_title')}</h1>
      <p role="status" className="mt-4">{t(msgs, text).replace('{s}', String(waitS))}</p>
      {view === 'signed_in' && (
        <div className="mt-4 flex gap-4">
          <button type="button" onClick={() => window.location.assign('/')} className="underline">
            {t(msgs, 'enter_continue')}
          </button>
          <button type="button" onClick={startOver} className="underline">
            {t(msgs, 'enter_start_over')}
          </button>
        </div>
      )}
    </main>
  );
}
