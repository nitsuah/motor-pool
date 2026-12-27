import { getPool } from '../persistence.js';
import {
  claimNextJob, heartbeatJob, completeJob, failJob,
  cancelJob, reapStaleJobs, getJob, listJobs
} from '../persistence.js';

export function shouldAllowShellExecution() {
  return process.env.NODE_ENV === 'development';
}

export function createJobQueue({ principalId, workerId, leaseSeconds = 300, pollIntervalMs = 5000 }) {
  return {
    // Claim next pending job for this principal
    async claim() { return claimNextJob(principalId, workerId, leaseSeconds); },

    // Heartbeat to extend lease
    async heartbeat(jobId) { return heartbeatJob(jobId, workerId, leaseSeconds); },

    // Complete job (fenced by worker)
    async complete(jobId, result) { return completeJob(jobId, workerId, result); },

    // Fail job (increments attempts, requeues if < max_attempts)
    async fail(jobId, error) { return failJob(jobId, workerId, error); },

    // Cancel job (fenced by principal)
    async cancel(jobId) { return cancelJob(jobId, principalId); },

    // Reap stale jobs (call periodically from a reaper)
    async reap() { return reapStaleJobs(leaseSeconds); },

    // Read job
    async get(jobId) { return getJob(jobId); },

    // List jobs for principal
    async list(status) { return listJobs(principalId, status); },

    // Start background reaper
    startReaper() {
      const timer = setInterval(() => this.reap(), pollIntervalMs);
      return { stop: () => clearInterval(timer) };
    },
  };
}
