import { getPool } from '../persistence.js';
import {
  claimNextJob, heartbeatJob, completeJob, failJob,
  cancelJob, reapStaleJobs, getJob, listJobs,
  claimRunnerJob, holdJob, releaseJob
} from '../persistence.js';

export function createJobQueue({ principalId, workerId, leaseSeconds = 300, pollIntervalMs = 5000 }) {
  return {
    // Claim next pending job for this principal
    async claim() { return claimNextJob(principalId, workerId, leaseSeconds); },

    // Runner claim: any owner's imp job in the tenant
    async claimForRunner(tenant) { return claimRunnerJob(tenant, workerId, leaseSeconds); },

    // Park this worker's own claim (fenced like complete/fail)
    async hold(jobId, attempt, reason) { return holdJob(jobId, { workerId, attempt }, reason); },

    // Owner controls
    async ownerHold(jobId, reason) { return holdJob(jobId, { principalId }, reason); },
    async release(jobId) { return releaseJob(jobId, principalId); },

    // Heartbeat to extend lease
    async heartbeat(jobId, attempt) { return heartbeatJob(jobId, workerId, attempt, leaseSeconds); },

    // Complete job (fenced by worker and claim attempt)
    async complete(jobId, attempt, result) { return completeJob(jobId, workerId, attempt, result); },

    // Fail job (increments attempts, requeues if < max_attempts)
    async fail(jobId, attempt, error) { return failJob(jobId, workerId, attempt, error); },

    // Cancel job (fenced by principal)
    async cancel(jobId) { return cancelJob(jobId, principalId); },

    // Reap stale jobs (call periodically from a reaper)
    async reap() { return reapStaleJobs(leaseSeconds); },

    // Read job
    async get(jobId) { return getJob(jobId); },

    // List jobs for principal
    async list(status) { return listJobs(principalId, status); },

    // Start background reaper
    startReaper(onReapError) {
      const timer = setInterval(() => {
        this.reap().catch((error) => onReapError?.(error));
      }, pollIntervalMs);
      timer.unref();
      return { stop: () => clearInterval(timer) };
    },
  };
}
