import { useEffect, useState } from 'react';
import type { AppState } from '../../../shared/types.ts';
import { t } from '../../../shared/i18n.ts';
import { base } from '../base.ts';
import { replaceRoute } from '../router.ts';
import { Icon } from '../components/icons.tsx';

interface AuthorizeInfo {
  client: {
    id: string;
    name: string;
    uri: string;
    logoUri: string;
    kind: 'dcr' | 'cimd';
  };
  redirectUri: string;
  redirectDisplay: string;
  isCustomScheme: boolean;
  requestedScope: 'read' | 'write';
  allowWrite: boolean;
  state: string;
  resource: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
}

interface AuthorizeError {
  code: string;
  message: string;
  canRedirect?: boolean;
  errorRedirectUrl?: string;
}

const cimdHost = (id: string) => {
  try {
    return new URL(id).hostname;
  } catch {
    return '';
  }
};

function localizedOAuthError(err: AuthorizeError): string {
  switch (err.code) {
    case 'ai_disabled':
      return t('ai.oauth.aiDisabled');
    case 'invalid_client':
      return t('ai.oauth.err.invalidClient');
    case 'invalid_redirect_uri':
      return t('ai.oauth.err.invalidRedirect');
    case 'invalid_target':
      return t('ai.oauth.err.invalidTarget');
    case 'unsupported_response_type':
    case 'invalid_request':
      return t('ai.oauth.invalidRequest');
    default:
      return err.message;
  }
}

/** OAuth 2.1 授权确认页（/oauth/authorize）：展示接入客户端、回调地址与读写权限，供机主确认或拒绝 */
export function OAuthAuthorize({ state }: { state: AppState }) {
  const [info, setInfo] = useState<AuthorizeInfo | null>(null);
  const [err, setErr] = useState<AuthorizeError | null>(null);
  const [loading, setLoading] = useState(true);
  const [scope, setScope] = useState<'read' | 'write'>('read');
  const [busy, setBusy] = useState<'approve' | 'deny' | null>(null);
  const ro = !!state.readonly;

  useEffect(() => {
    if (ro) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setErr(null);
    fetch(base(`/api/oauth/authorize${location.search}`), { credentials: 'same-origin' })
      .then(async (res) => {
        const data = (await res.json().catch(() => ({}))) as Partial<AuthorizeInfo> & {
          error?: string;
          message?: string;
          canRedirect?: boolean;
          errorRedirectUrl?: string;
        };
        if (cancelled) return;
        if (!res.ok || !data.client) {
          setErr({
            code: data.error ?? 'invalid_request',
            message: data.message ?? t('ai.oauth.invalidRequest'),
            canRedirect: data.canRedirect,
            errorRedirectUrl: data.errorRedirectUrl,
          });
          setInfo(null);
          return;
        }
        const parsed = data as AuthorizeInfo;
        setInfo(parsed);
        setScope(parsed.allowWrite ? parsed.requestedScope : 'read');
      })
      .catch(() => {
        if (!cancelled) setErr({ code: 'network', message: t('ai.oauth.loadFailed') });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [ro]);

  const submit = async (decision: 'approve' | 'deny') => {
    if (!info || busy) return;
    setBusy(decision);
    setErr(null);
    try {
      const res = await fetch(base('/api/oauth/authorize'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision,
          responseType: 'code',
          clientId: info.client.id,
          redirectUri: info.redirectUri,
          codeChallenge: info.codeChallenge,
          codeChallengeMethod: info.codeChallengeMethod,
          requestedScope: info.allowWrite ? 'mcp:read mcp:write' : 'mcp:read',
          scope: info.allowWrite ? scope : 'read',
          state: info.state,
          resource: info.resource,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { redirectTo?: string; error?: string; message?: string };
      if (!res.ok || !data.redirectTo) {
        setErr({ code: data.error ?? 'server_error', message: data.message ?? t('ai.oauth.loadFailed') });
        setBusy(null);
        return;
      }
      location.assign(data.redirectTo);
    } catch {
      setErr({ code: 'network', message: t('ai.oauth.loadFailed') });
      setBusy(null);
    }
  };

  if (loading) return <div className="login" />;

  if (ro) {
    return (
      <div className="login">
        <div className="login-card oauth-card fade-in">
          <img src={base('/icons/icon-192.png')} alt="" />
          <h1>{t('ai.oauth.title')}</h1>
          <p>{t('ai.oauth.readonly')}</p>
          <button type="button" className="btn primary" onClick={() => replaceRoute('overview')}>
            {t('ai.oauth.backHome')}
          </button>
        </div>
      </div>
    );
  }

  if (err && !info) {
    return (
      <div className="login">
        <div className="login-card oauth-card fade-in">
          <img src={base('/icons/icon-192.png')} alt="" />
          <h1>{t('ai.oauth.errorTitle')}</h1>
          <p>{localizedOAuthError(err)}</p>
          <div className="oauth-actions">
            {err.canRedirect && err.errorRedirectUrl && (
              <a className="btn" href={err.errorRedirectUrl}>
                {t('ai.oauth.returnToApp')}
              </a>
            )}
            <button type="button" className="btn primary" onClick={() => replaceRoute('connect')}>
              {t('ai.oauth.backHome')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!info) return null;

  const verifiedHost = info.client.kind === 'cimd' ? cimdHost(info.client.id) : '';
  const scopeOptions: Array<'write' | 'read'> = info.allowWrite ? ['write', 'read'] : ['read'];

  return (
    <div className="login">
      <div className="login-card oauth-card fade-in">
        <img src={base('/icons/icon-192.png')} alt="" />
        <h1>{t('ai.oauth.title')}</h1>
        <p>{t('ai.oauth.subtitle', { name: info.client.name })}</p>

        <div className="oauth-meta">
          <div className="oauth-meta-row">
            <span>{t('ai.oauth.clientLabel')}</span>
            <b className="oauth-meta-val">
              {info.client.name}
              {verifiedHost ? <span className="oauth-badge verified">{verifiedHost}</span> : <span className="oauth-badge">{t('ai.oauth.dynamicClient')}</span>}
            </b>
          </div>
          <div className="oauth-meta-row">
            <span>{t('ai.oauth.callbackLabel')}</span>
            <code className="oauth-meta-code">{info.redirectDisplay}</code>
          </div>
          {info.isCustomScheme && <small className="oauth-meta-note">{t('ai.oauth.customSchemeHint')}</small>}
        </div>

        <div className="ai-scopes oauth-scopes" role="radiogroup" aria-label={t('ai.scope.label')}>
          {scopeOptions.map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={scope === s}
              className={`ai-scope-card ${scope === s ? 'on' : ''}`}
              onClick={() => setScope(s)}
            >
              <span className="ai-radio" />
              <span>
                <b>{s === 'write' ? t('ai.scope.write') : t('ai.scope.read')}</b>
                <small>{s === 'write' ? t('ai.scope.writeDesc') : t('ai.scope.readDesc')}</small>
              </span>
            </button>
          ))}
        </div>

        {err && <p className="oauth-inline-err">{err.message}</p>}

        <div className="oauth-actions">
          <button type="button" className="btn" disabled={!!busy} onClick={() => void submit('deny')}>
            {t('ai.oauth.deny')}
          </button>
          <button type="button" className="btn primary" disabled={!!busy} onClick={() => void submit('approve')}>
            <Icon name="check" size={16} /> {busy === 'approve' ? t('ai.oauth.approving') : t('ai.oauth.allow')}
          </button>
        </div>
      </div>
    </div>
  );
}
