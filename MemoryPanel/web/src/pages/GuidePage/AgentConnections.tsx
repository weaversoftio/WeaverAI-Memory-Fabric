import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CopyButton } from './CopyButton';

const targets = {
  Cursor: '~/.cursor/mcp.json',
  Cline: 'MCP Servers → Configure → Configure MCP Servers',
  'Claude Code': '~/.claude.json',
  Codex: '~/.codex/config.toml',
};

function template(client: string) {
  const url = 'https://platform.example.com/api/mcp-proxy/memory-mcp/';
  const headers = { Authorization: 'Bearer YOUR_PLATFORM_TOKEN' };
  if (client === 'Codex') {
    return `[mcp_servers.memory-mcp]
url = "${url}"

[mcp_servers.memory-mcp.http_headers]
Authorization = "${headers.Authorization}"`;
  }
  const type =
    client === 'Cline' ? 'streamableHttp' : client === 'Claude Code' ? 'http' : undefined;
  return JSON.stringify({ mcpServers: { 'memory-mcp': { type, url, headers } } }, null, 2);
}

export function AgentConnections() {
  const { t } = useTranslation();
  const [client, setClient] = useState<keyof typeof targets>('Cursor');
  const snippet = template(client);
  return (
    <section className="guide-surface guide-connect">
      <h2>{t('guide.connect.title')}</h2>
      <div className="guide-ide-list">
        {(Object.keys(targets) as (keyof typeof targets)[]).map((name) => (
          <button
            type="button"
            key={name}
            aria-pressed={client === name}
            className={client === name ? 'active' : ''}
            onClick={() => setClient(name)}
          >
            <b>{name}</b>
          </button>
        ))}
      </div>
      {client === 'Cline' && (
        <>
          <h3>{t('guide.connect.local')}</h3>
          <ol>
            <li>{t('guide.connect.endpoint')}</li>
            <li>{t('guide.connect.provider')}</li>
            <li>{t('guide.connect.model')}</li>
          </ol>
          <h3>{t('guide.connect.optional')}</h3>
        </>
      )}
      <ol>
        <li>{t('guide.connect.get', { client })}</li>
        <li>
          {t('guide.connect.merge')} <code dir="ltr">{targets[client]}</code>
          {client === 'Cline' && (
            <p>
              Cline CLI <code dir="ltr">~/.cline/data/settings/cline_mcp_settings.json</code>
            </p>
          )}
          <div className="guide-code-card">
            <header>
              <h3>{t('guide.connect.example')}</h3>
              <CopyButton value={snippet} />
            </header>
            <pre>{snippet}</pre>
          </div>
          {t('guide.connect.secret')}
        </li>
        <li>
          {t('guide.connect.verify')} <code>memory_whoami</code>
        </li>
      </ol>
      <p>{t('guide.connect.help')}</p>
    </section>
  );
}
