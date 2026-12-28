import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Modal } from '@/components/ui';
import { metaPost } from '@/lib/api/base';
import './integration-diagnostics.css';

type Check = {
  name: string;
  state: 'available' | 'configured' | 'failed' | 'disabled' | 'unknown';
  guidance: string;
  lastSuccess?: string;
  lastError?: string;
  failedAt?: string;
};
type Report = {
  checks: Check[];
  checkedAt: string;
  version: string;
  revision: string;
  core: string;
  hub: string;
};
const time = (iso: string) => new Date(iso).toLocaleString();

export function IntegrationDiagnostics({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [report, setReport] = useState<Report>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setFailed(false);
    metaPost<Report>('integration-diagnostics').then(data => {
      if (active) setReport(data);
    }).catch(() => { if (active) setFailed(true); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [attempt]);

  return <Modal visible caption={t('header.diagnostics')} size="l" onClose={onClose}>
    <Modal.Body>
      <section className="integration-report" aria-busy={loading}>
        <header>
          <span aria-live="polite">{report ? 'Checked ' + time(report.checkedAt) : 'Integration checks'}</span>
          <button type="button" disabled={loading} onClick={() => setAttempt(n => n + 1)}>
            {loading ? 'Checking…' : 'Run checks'}
          </button>
        </header>
        {failed && <Alert type="error">Could not refresh diagnostics. Check administrator access and the Panel’s proxy connection.</Alert>}
        {report && <>
          <p>The Panel checks Core and Hub connectivity on refresh. Other results reflect configuration and recent traffic on this proxy replica. Expand a row for details.</p>
          {report.checks.map(check => <details key={check.name}>
            <summary><span>{check.name}</span><strong data-state={check.state}>{check.state}</strong></summary>
            <p>{check.guidance}</p>
            {check.lastSuccess && <p>Last success · {time(check.lastSuccess)}</p>}
            {check.failedAt && <p>Last error · {check.lastError} · {time(check.failedAt)}</p>}
          </details>)}
          <footer>Release {report.version} · Proxy {report.revision.slice(0, 12)} · Hub {report.hub.slice(0, 12)} · Core {report.core.slice(0, 12)}</footer>
        </>}
      </section>
    </Modal.Body>
  </Modal>;
}
