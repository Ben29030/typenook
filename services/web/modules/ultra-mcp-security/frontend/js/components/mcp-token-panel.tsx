import { useCallback, useEffect, useState } from 'react'
import { deleteJSON, getJSON, postJSON } from '@/infrastructure/fetch-json'
import { CopyToClipboard } from '@/shared/components/copy-to-clipboard'
import OLButton from '@/shared/components/ol/ol-button'

type TokenSummary = {
  _id: string
  tokenPartial: string
  label: string
  access: 'read' | 'write'
  createdAt: string
  expiresAt: string
  lastUsedAt?: string
}

type AuditEntry = {
  ts: string
  tokenPartial: string
  tool: string
  ok: boolean
  ms: number
}

const day = (value?: string) =>
  value ? new Date(value).toLocaleDateString() : 'never'

export default function McpTokenPanel({ projectId }: { projectId: string }) {
  const base = `/project/${projectId}/mcp-tokens`
  const [tokens, setTokens] = useState<TokenSummary[]>([])
  const [audit, setAudit] = useState<AuditEntry[]>([])
  const [access, setAccess] = useState<'read' | 'write'>('read')
  const [expiresInDays, setExpiresInDays] = useState(30)
  const [label, setLabel] = useState('')
  const [created, setCreated] = useState('')
  const [error, setError] = useState('')

  const reload = useCallback(async () => {
    const [nextTokens, nextAudit] = await Promise.all([
      getJSON(base),
      getJSON(`/project/${projectId}/mcp-audit`),
    ])
    setTokens(nextTokens as TokenSummary[])
    setAudit(nextAudit as AuditEntry[])
  }, [base, projectId])

  useEffect(() => {
    reload().catch(() => setError('The tokens could not be loaded.'))
  }, [reload])

  const create = async () => {
    setError('')
    setCreated('')
    try {
      const result: any = await postJSON(base, {
        body: { access, expiresInDays, label },
      })
      setCreated(result.token)
      setLabel('')
      await reload()
    } catch {
      setError(
        access === 'write'
          ? 'The token could not be created. Write tokens need edit access to this project.'
          : 'The token could not be created. You need to be a member of this project.'
      )
    }
  }

  const revoke = async (id: string) => {
    setError('')
    try {
      await deleteJSON(`${base}/${id}`)
      await reload()
    } catch {
      setError('The token could not be revoked.')
    }
  }

  return (
    <div className="mb-3">
      <p>
        MCP tokens work for this project only. A read token can not change
        anything. Site admins need to be members of the project as well.
      </p>
      <div className="d-flex flex-wrap gap-2 align-items-end mb-2">
        <label className="form-label mb-0">
          Access
          <select
            className="form-select"
            value={access}
            onChange={event => setAccess(event.target.value as 'read' | 'write')}
          >
            <option value="read">Read</option>
            <option value="write">Read and write</option>
          </select>
        </label>
        <label className="form-label mb-0">
          Expires after
          <select
            className="form-select"
            value={expiresInDays}
            onChange={event => setExpiresInDays(Number(event.target.value))}
          >
            <option value={7}>7 days</option>
            <option value={30}>30 days</option>
            <option value={90}>90 days</option>
            <option value={365}>1 year</option>
          </select>
        </label>
        <label className="form-label mb-0 flex-grow-1">
          Name (optional)
          <input
            className="form-control"
            value={label}
            maxLength={80}
            onChange={event => setLabel(event.target.value)}
          />
        </label>
        <OLButton variant="primary" onClick={create}>
          Create token
        </OLButton>
      </div>

      {error && <div className="text-danger small mb-2">{error}</div>}

      {created && (
        <div className="git-bridge-copy justify-content-between align-items-start mb-2">
          <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            <div className="small text-muted">
              Copy this token now. It is not shown again.
            </div>
            <code data-testid="mcp-new-token">{created}</code>
          </div>
          <span>
            <CopyToClipboard content={created} kind="text" />
          </span>
        </div>
      )}

      {tokens.length > 0 && (
        <table className="table table-sm small">
          <thead>
            <tr>
              <th>Token</th>
              <th>Name</th>
              <th>Access</th>
              <th>Expires</th>
              <th>Last used</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {tokens.map(token => (
              <tr key={token._id}>
                <td>
                  <code>{token.tokenPartial}…</code>
                </td>
                <td>{token.label}</td>
                <td>{token.access}</td>
                <td>{day(token.expiresAt)}</td>
                <td>{day(token.lastUsedAt)}</td>
                <td className="text-end">
                  <OLButton
                    variant="danger-ghost"
                    size="sm"
                    onClick={() => revoke(token._id)}
                  >
                    Revoke
                  </OLButton>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {audit.length > 0 && (
        <details className="small mb-2">
          <summary>Recent MCP activity</summary>
          <ul className="list-unstyled mb-0 mt-1">
            {audit.map((entry, index) => (
              <li key={index}>
                {new Date(entry.ts).toLocaleString()} · <code>{entry.tool}</code>{' '}
                · {entry.tokenPartial}… · {entry.ok ? 'ok' : 'failed'}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}
