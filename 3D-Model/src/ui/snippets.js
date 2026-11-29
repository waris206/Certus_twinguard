/** The curl line that makes a sensor report, shared by the add-sensor dialog and the System tab. */
export function curlExample({ deviceId, type, sample, ingestProtected }) {
  const auth = ingestProtected ? '  -H "Authorization: Bearer <ingest-token>" \\\n' : ''
  return `curl -X POST ${location.origin}/api/telemetry \\\n  -H "Content-Type: application/json" \\\n${auth}  -d '{"deviceId":"${deviceId}","type":"${type}",${sample}}'`
}
