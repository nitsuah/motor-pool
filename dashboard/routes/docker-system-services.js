/** Registers GET /system/services on the shared docker router (moved from routes/docker.js unchanged). */
export function registerSystemServicesRoutes(router, {
  DOCKER_CONTROL_ENABLED,
  PRIMARY_LLM_URL_CANDIDATES,
  IN_DOCKER,
  getServiceRegistry,
  resolvePrimaryLlmUrl,
  checkTcpService,
  checkHttpService,
  execFileAsync,
  logStructured,
}) {
  router.get('/system/services', async (req, res) => {
    try {
      const registry = getServiceRegistry();
      const primaryResolution = await resolvePrimaryLlmUrl();

      const ollamaUrl = primaryResolution.url;

      const serviceEntries = await Promise.all(
        Object.values(registry).map(async (service) => {
          // Any service explicitly disabled via env var (controllable=false + disabledReason set)
          if (!service.controllable && service.disabledReason) {
            return [
              service.key,
              {
                ...service,
                running: false,
                status: 'disabled',
                resolvedUrl: null,
              },
            ];
          }

          const candidateUrl = service.key === 'ollama' ? ollamaUrl : service.candidates[0];

          try {
            if (service.checkType === 'tcp') {
              await checkTcpService(candidateUrl, 3000);
            } else {
              const probeUrl = `${candidateUrl}${service.probePath || '/'}`;
              await checkHttpService(probeUrl, 3000);
            }
            return [
              service.key,
              {
                ...service,
                running: true,
                status: 'healthy',
                resolvedUrl: candidateUrl,
              },
            ];
          } catch {
            return [
              service.key,
              {
                ...service,
                running: false,
                status: 'unavailable',
                resolvedUrl: candidateUrl,
              },
            ];
          }
        })
      );
      const services = Object.fromEntries(serviceEntries);

      // Fetch per-container resource usage from `docker stats`
      let containerStats = {};
      try {
        const { stdout } = await execFileAsync('docker', [
          'stats', '--no-stream', '--format',
          '{"name":"{{.Name}}","cpu":"{{.CPUPerc}}","mem":"{{.MemUsage}}","memPerc":"{{.MemPerc}}","net":"{{.NetIO}}","block":"{{.BlockIO}}"}',
        ], { timeout: 10000 });
        for (const line of stdout.trim().split('\n').filter(Boolean)) {
          try {
            const entry = JSON.parse(line);
            // Normalize container name → service key (strip leading slash, project prefix)
            const rawName = entry.name.replace(/^\//, '');
            containerStats[rawName] = {
              cpu: entry.cpu,
              mem: entry.mem,
              memPerc: entry.memPerc,
              net: entry.net,
              block: entry.block,
            };
          } catch { /* skip malformed line */ }
        }
        // Attach stats to matching service entries by composeService name
        for (const svc of Object.values(services)) {
          if (!svc.composeService) continue;
          const match = Object.entries(containerStats).find(([name]) =>
            name === svc.composeService || name.includes(svc.composeService)
          );
          if (match) svc.stats = match[1];
        }
      } catch { /* docker not available or not running — stats remain absent */ }

      res.json({
        success: true,
        dockerControlEnabled: DOCKER_CONTROL_ENABLED,
        inDocker: IN_DOCKER,
        services,
        containerStats,
        primaryLlm: {
          resolvedUrl: primaryResolution.url,
          discovered: primaryResolution.discovered,
          candidates: PRIMARY_LLM_URL_CANDIDATES,
        },
      });
    } catch (error) {
      logStructured('error', 'system_services_failed', { error: error.message });
      res.status(500).json({ success: false, error: 'Failed to load system services' });
    }
  });
}
