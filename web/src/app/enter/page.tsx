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

import { useEffect, useState } from 'react';
import { useLanguage } from '@/contexts/language-context';
import { messages, t } from '@/i18n';
import { codeFromHash, submitCode } from '@/lib/entry-code';

type View = 'working' | 'invalid' | 'wait' | 'unavailable';

export default function EnterPage() {
  const { locale } = useLanguage();
  const msgs = messages[locale];
  const [view, setView] = useState<View>('working');

  useEffect(() => {
    const code = codeFromHash(window.location.hash);
    // Drop the fragment before anything else can copy or share the address.
    window.history.replaceState(null, '', window.location.pathname);
    if (!code) {
      setView('invalid');
      return;
    }
    void submitCode(code).then((out) => {
      if (out.kind === 'entered') window.location.replace('/');
      else setView(out.kind);
    });
  }, []);

  const text =
    view === 'working' ? 'enter_working'
    : view === 'invalid' ? 'enter_invalid'
    : view === 'wait' ? 'enter_wait'
    : 'enter_unavailable';

  return (
    <main className="mx-auto max-w-md p-8 text-slate-100">
      <h1 className="text-xl font-semibold">{t(msgs, 'page_title')}</h1>
      <p role="status" className="mt-4">{t(msgs, text)}</p>
    </main>
  );
}
