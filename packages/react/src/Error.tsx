export interface ErrorPageProps {
  status: number
  code: string
  message: string
  requestId?: string
}

export default function ErrorPage({ status, code, message, requestId }: ErrorPageProps) {
  return (
    <main className="fellow-error" style={{ maxWidth: '34rem', margin: '12vh auto', padding: '0 1.5rem', fontFamily: 'system-ui, sans-serif' }}>
      <p style={{ fontSize: '0.875rem', letterSpacing: '0.08em', textTransform: 'uppercase', color: '#6b7280', margin: 0 }}>{status}</p>
      <h1 style={{ fontSize: '1.5rem', margin: '0.35rem 0 0.75rem' }}>{message}</h1>
      <p style={{ color: '#6b7280', fontSize: '0.875rem' }}>
        <code>{code}</code>
        {requestId ? <span> · {requestId}</span> : null}
      </p>
    </main>
  )
}
