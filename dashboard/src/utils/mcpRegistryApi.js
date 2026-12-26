/**
 * Retrieve MCP registry providers.
 * Never throws and never computes a savings figure.
 */
export async function getProviders(fetcher = fetch) {
  try {
    const res = await fetcher('/api/mcp-registry');
    if (!res.ok) {
      return { ok: false };
    }
    const data = await res.json();
    if (!data.success) {
      return { ok: false };
    }
    return { ok: true, providers: data.providers };
  } catch {
    return { ok: false };
  }
}
