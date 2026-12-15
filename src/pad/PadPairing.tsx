import { useEffect, useState } from 'react';
import { Tablet, Wifi } from 'lucide-react';
import { exchangePadQr, padFetch } from './pad-api';

type PairRequest = {
  ok?: boolean;
  error?: string;
  requestId: string;
  claimSecret: string;
  code: string;
  expiresAt: number;
};

function clearPairHash() {
  if (new URLSearchParams(location.hash.slice(1)).has('pair')) {
    history.replaceState(null, '', location.pathname + location.search);
  }
}

export function PadPairing({ onPaired }: { onPaired: () => void }) {
  const [checking, setChecking] = useState(true);
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState<PairRequest>();
  const [requesting, setRequesting] = useState(false);
  const [checkAttempt, setCheckAttempt] = useState(0);
  const [canRetryQr, setCanRetryQr] = useState(false);

  useEffect(() => {
    function checkNewQr() {
      if (!new URLSearchParams(location.hash.slice(1)).get('pair')) return;
      setPending(undefined);
      setChecking(true);
      setMessage('');
      setCanRetryQr(false);
      setCheckAttempt((attempt) => attempt + 1);
    }
    window.addEventListener('hashchange', checkNewQr);
    return () => window.removeEventListener('hashchange', checkNewQr);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const pairToken = new URLSearchParams(location.hash.slice(1)).get('pair');
    async function check() {
      let pairingError = '';
      try {
        if (pairToken) {
          const result = await exchangePadQr(pairToken);
          if (cancelled) return;
          if (result.ok) {
            clearPairHash();
          } else {
            pairingError = result.error ?? '无法使用此二维码配对';
            setCanRetryQr(true);
          }
        }
        const result = await padFetch<{ ok?: boolean; authenticated: boolean }>('session?role=pad', undefined, controller.signal);
        if (cancelled) return;
        if (result.authenticated) {
          clearPairHash();
          onPaired();
          return;
        }
        setMessage(pairingError);
      } catch {
        if (!cancelled) {
          setMessage('无法连接电脑，请确认两台设备在同一局域网后重试');
          setCanRetryQr(Boolean(pairToken));
        }
      } finally {
        if (!cancelled) setChecking(false);
      }
    }
    void check();
    return () => { cancelled = true; controller.abort(); };
  }, [checkAttempt, onPaired]);

  useEffect(() => {
    if (!pending) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const { requestId, claimSecret, expiresAt } = pending;

    async function poll() {
      if (controller.signal.aborted) return;
      if (Date.now() >= expiresAt) {
        setPending(undefined);
        setMessage('配对码已过期，请重新申请');
        return;
      }
      try {
        const result = await padFetch<{ ok?: boolean; error?: string; status?: string }>(
          'pair/claim', { requestId, claimSecret }, controller.signal,
        );
        if (controller.signal.aborted) return;
        if (result.status === 'approved') {
          clearPairHash();
          onPaired();
          return;
        }
        if (result.status === 'rejected' || result.status === 'expired') {
          setPending(undefined);
          setMessage(result.status === 'expired' ? '配对码已过期，请重新申请' : '电脑端拒绝了配对申请');
          return;
        }
        setMessage(result.error ?? '');
      } catch {
        if (controller.signal.aborted) return;
        setMessage('暂时无法连接电脑，正在重试');
      }
      timer = window.setTimeout(() => void poll(), 1400);
    }
    timer = window.setTimeout(() => void poll(), 850);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [pending, onPaired]);

  async function requestCode() {
    setRequesting(true);
    setMessage('');
    try {
      const result = await padFetch<PairRequest>('pair/request', { role: 'pad' });
      if (result.ok) {
        clearPairHash();
        setCanRetryQr(false);
        setPending(result);
      } else setMessage(result.error ?? '配对请求失败，请重试');
    } catch {
      setMessage('无法连接电脑，请重试');
    } finally {
      setRequesting(false);
    }
  }

  return (
    <main className="pad-entry">
      <section className="pad-entry-card" aria-label="平板配对">
        <div className="pad-entry-icon"><Tablet size={29} strokeWidth={1.6} /></div>
        <p className="pad-entry-brand">YourOwn Live</p>
        <h1>平板工作台</h1>
        <p>在电脑端打开投屏面板，扫描平板配对二维码。也可以申请配对码，在电脑端核对后允许接入。</p>
        {checking ? <span role="status">正在检查配对状态…</span> : pending ? (
          <>
            <output className="pad-pair-code" aria-label="平板配对码">{pending.code}</output>
            <span className="pad-entry-wait" role="status"><Wifi size={17} />等待电脑端确认</span>
            <button type="button" onClick={() => setPending(undefined)}>取消申请</button>
          </>
        ) : (
          <div className="pad-entry-actions">
            <button type="button" className="pad-primary" disabled={requesting} onClick={() => void requestCode()}>
              {requesting ? '正在申请…' : '申请 6 位配对码'}
            </button>
            {canRetryQr && <button type="button" onClick={() => { setChecking(true); setCheckAttempt((attempt) => attempt + 1); }}>重试扫码配对</button>}
          </div>
        )}
        {message && <p className="pad-entry-error" role="status">{message}</p>}
      </section>
    </main>
  );
}
