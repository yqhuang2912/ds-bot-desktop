import { useCallback, useEffect, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'

// A plan belongs to the exact task and target that produced it. Do not expose a
// previous response to a render which has already selected another target.
export function useWorkspaceQuery(endpoint, body, enabled = true) {
  const payload = JSON.stringify(body)
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState(null)
  const reload = useCallback(() => setRevision(value => value + 1), [])
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    const publish = state => {
      if (!controller.signal.aborted) setResult({ endpoint, payload, revision, ...state })
    }
    call(endpoint, JSON.parse(payload), controller.signal)
      .then(data => publish({ data }), error => publish({ error }))
    return () => controller.abort()
  }, [endpoint, payload, enabled, revision])
  const current = enabled && result?.endpoint === endpoint && result.payload === payload && result.revision === revision
  return { data: current ? result.data : undefined, error: current ? result.error : undefined, loading: enabled && !current, reload }
}
