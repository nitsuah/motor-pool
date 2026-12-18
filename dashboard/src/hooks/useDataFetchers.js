import { useCallback } from 'react';
import { toast } from '../components/Toast.jsx';

/** Stable data fetchers for the dashboard; each only touches the state setters passed in. */
export function useDataFetchers({
  setActiveSessionMessages,
  setCurrentEndpoint,
  setCurrentModel,
  setDemoMode,
  setDockerStatus,
  setMetricsErrors,
  setMetricsFeedback,
  setMetricsSafety,
  setMetricsSummary,
  setModels,
  setSessions,
  setSystemInfo,
  setSystemServices,
  activeSessionRef,
}) {
  // ── Stable data fetchers (passed to hooks — deps are all React state setters) ──
  const fetchDockerStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/docker/status');
      const data = await res.json();
      setDockerStatus(data);
    } catch {
      setDockerStatus({ dockerRunning: false, errors: ['Failed to connect'] });
    }
  }, []);

  const fetchSystemServices = useCallback(async () => {
    try {
      const res = await fetch('/api/system/services');
      const data = await res.json();
      if (data.success) setSystemServices(data);
    } catch { setSystemServices(null); }
  }, []);

  const fetchSessions = useCallback(async () => {
    try {
      const res = await fetch('/api/sessions');
      const data = await res.json();
      if (data.success) setSessions(data.sessions);
    } catch (error) { console.error('Error fetching sessions:', error); }
  }, []);

  const fetchSessionDetails = useCallback(async (id) => {
    try {
      const res = await fetch(`/api/sessions/${id}`);
      const data = await res.json();
      if (data.success && data.session) {
        setSessions(prev => prev.map(s => s.id === id
          ? { ...s, messageCount: (data.session.messages || []).length, endpoint: data.session.endpoint, model: data.session.model, experience: data.session.experience, safetyMode: data.session.safetyMode }
          : s
        ));
        if (id === activeSessionRef.current) {
          setActiveSessionMessages(data.session.messages || []);
          setCurrentEndpoint(data.session.endpoint);
          setCurrentModel(data.session.model);
        }
      }
    } catch (error) { toast.error(`Failed to load session: ${error.message}`); }
  }, []);
  // ── Other data fetchers ───────────────────────────────────────────────────
  const fetchModels = useCallback(async () => {
    try {
      const res = await fetch('/api/models');
      const data = await res.json();
      if (data.success) setModels(data.models);
    } catch (error) { console.error('Error fetching models:', error); }
  }, []);

  const fetchSystemInfo = useCallback(async () => {
    try {
      const res = await fetch('/api/system/info');
      const data = await res.json();
      if (data.success) setSystemInfo(data.system);
    } catch (error) { console.error('Error fetching system info:', error); }
  }, []);

  const fetchDemoMode = useCallback(async () => {
    try {
      const res = await fetch('/api/demo-mode');
      const data = await res.json();
      if (data.success) {
        setDemoMode({ enabled: !!data.enabled, enforcedExperience: data.enforcedExperience || null, allowedEndpoints: data.allowedEndpoints || [] });
      }
    } catch (error) { console.error('Error fetching demo mode:', error); }
  }, []);

  const fetchMetrics = useCallback(async () => {
    try {
      const [summary, safety, feedback, errors] = await Promise.all([
        fetch('/api/metrics/summary').then(r => r.json()),
        fetch('/api/metrics/safety').then(r => r.json()),
        fetch('/api/metrics/feedback').then(r => r.json()),
        fetch('/api/metrics/errors').then(r => r.json()),
      ]);
      if (summary.success) setMetricsSummary(summary.summary);
      if (safety.success) setMetricsSafety(safety.safety);
      if (feedback.success) setMetricsFeedback(feedback.feedback);
      if (errors.success) setMetricsErrors(errors.errors);
    } catch (error) { console.error('Error fetching metrics:', error); }
  }, []);

  return { fetchDockerStatus, fetchSystemServices, fetchSessions, fetchSessionDetails, fetchModels, fetchSystemInfo, fetchDemoMode, fetchMetrics };
}
