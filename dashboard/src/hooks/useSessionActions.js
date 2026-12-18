import { useCallback } from 'react';
import { toast } from '../components/Toast.jsx';
import { getUserRole } from '../constants/app-config.js';

export function useSessionActions({
  userId,
  activeSession,
  activeSessionMessages,
  selectedExperience,
  currentEndpoint,
  currentModel,
  dockerStatus,
  demoMode,
  setSelectedExperience,
  setCurrentEndpoint,
  setCurrentModel,
  setActiveSession,
  setActiveSessionMessages,
  fetchSessions,
  fetchSessionDetails,
  getAvailableEndpoints,
  getPreferredModelForEndpoint,
  endpointSwitchSerialRef,
  activeSessionRef,
}) {
  const createSession = useCallback(async (experienceKey) => {
    const experience = typeof experienceKey === 'string' ? experienceKey : selectedExperience;
    if (experience !== selectedExperience) setSelectedExperience(experience);
    try {
      const availableEndpoints = getAvailableEndpoints(experience);
      const onlineEndpoints = availableEndpoints.filter((key) => {
        const ep = dockerStatus?.endpoints?.[key];
        if (dockerStatus?.endpoints) return ep ? ep.live === true : false;
        return true;
      });
      const pool = onlineEndpoints.length ? onlineEndpoints : availableEndpoints;
      const endpoint = pool.includes(currentEndpoint) ? currentEndpoint : pool[0];
      const model = getPreferredModelForEndpoint(endpoint);
      const res = await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, endpoint, userId: userId.current, userRole: getUserRole(), experience }),
      });
      const data = await res.json();
      if (data.success) {
        setCurrentEndpoint(data.session.endpoint);
        setCurrentModel(data.session.model);
        setActiveSession(data.session.id);
        fetchSessions();
      }
    } catch (error) { toast.error(`Failed to create session: ${error.message}`); }
  }, [selectedExperience, setSelectedExperience, dockerStatus, currentEndpoint, getAvailableEndpoints, getPreferredModelForEndpoint, setCurrentEndpoint, setCurrentModel, setActiveSession, fetchSessions, userId]);

  const renameSession = useCallback(async (id, name) => {
    if (!name?.trim()) return;
    try {
      const res = await fetch(`/api/sessions/${id}/name`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim() }),
      });
      const data = await res.json();
      if (data.success) { fetchSessions(); toast.success('Session renamed'); }
      else toast.error(data.error || 'Rename failed');
    } catch (err) { toast.error(`Rename failed: ${err.message}`); }
  }, [fetchSessions]);

  const deleteSession = useCallback(async (id) => {
    try {
      await fetch(`/api/sessions/${id}`, { method: 'DELETE' });
      if (activeSession === id) setActiveSession(null);
      fetchSessions();
    } catch (error) { toast.error(`Delete failed: ${error.message}`); }
  }, [activeSession, setActiveSession, fetchSessions]);

  const forkSession = useCallback(async (sessionId, messageIndex) => {
    try {
      const res = await fetch(`/api/sessions/${sessionId}/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ atMessageIndex: messageIndex }),
      });
      const data = await res.json();
      if (!data.success) { toast.error(data.error || 'Fork failed'); return; }
      toast.success?.(`Forked: ${data.session.name} (${data.session.messageCount} messages)`);
      fetchSessions();
      setActiveSession(data.session.id);
    } catch (err) { toast.error(`Fork failed: ${err.message}`); }
  }, [fetchSessions, setActiveSession]);

  const sendFeedback = useCallback(async (messageIndex, positive) => {
    if (!activeSession) return;
    const targetMessage = activeSessionMessages[messageIndex];
    if (!targetMessage || targetMessage.role !== 'assistant' || targetMessage.feedback) return;
    try {
      const res = await fetch(`/api/sessions/${activeSession}/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageIndex, positive }),
      });
      const data = await res.json();
      if (!data.success) { toast.error(data.error || 'Failed to send feedback'); return; }
      setActiveSessionMessages((prev) => prev.map((msg, idx) => (idx === messageIndex ? { ...msg, feedback: positive ? 'up' : 'down' } : msg)));
    } catch (error) { toast.error(`Failed to send feedback: ${error.message}`); }
  }, [activeSession, activeSessionMessages, setActiveSessionMessages]);

  const switchEndpoint = useCallback(async (endpoint, model, prevEndpoint, prevModel) => {
    const sessionId = activeSession;
    if (!sessionId) return;
    const serial = (endpointSwitchSerialRef.current[sessionId] || 0) + 1;
    endpointSwitchSerialRef.current[sessionId] = serial;
    try {
      const res = await fetch(`/api/sessions/${sessionId}/model`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint, model }),
      });
      const data = await res.json();
      const isLatest = endpointSwitchSerialRef.current[sessionId] === serial && activeSessionRef.current === sessionId;
      if (!data.success) {
        toast.error(data.error || data.message || 'Failed to switch model');
        if (isLatest) { setCurrentEndpoint(prevEndpoint); setCurrentModel(prevModel); }
        return;
      }
      if (isLatest) { setCurrentEndpoint(endpoint); setCurrentModel(model); }
      fetchSessions();
    } catch (error) {
      const isLatest = endpointSwitchSerialRef.current[sessionId] === serial && activeSessionRef.current === sessionId;
      toast.error(`Model switch failed: ${error.message}`);
      if (isLatest) { setCurrentEndpoint(prevEndpoint); setCurrentModel(prevModel); }
    }
  }, [activeSession, endpointSwitchSerialRef, activeSessionRef, setCurrentEndpoint, setCurrentModel, fetchSessions]);

  return { createSession, renameSession, deleteSession, forkSession, sendFeedback, switchEndpoint };
}
