/**
 * The queue job lease a workflow run executes under (set by the queue
 * processor around each job), so the engine can stop at the next step once
 * the lease is lost.
 *
 * Before, a worker whose lease ran out (renew_job_leases stopped returning
 * the job: a long event-loop stall, a slow database, an admin's recover)
 * kept running the run's remaining steps while the queue handed the job to
 * another worker, which continued the same run from its checkpoint: steps
 * after the hand-over ran twice (emails, tasks, requests). Only the first
 * worker's job result was discarded.
 */
import { AsyncLocalStorage } from "node:async_hooks"

export interface RunLease {
  /** Set by the lease keeper once the lease is gone. */
  lost?: boolean
}

const leaseStorage = new AsyncLocalStorage<RunLease>()

/** Run `fn` (one queue job) under `lease`. */
export function runUnderLease<T>(lease: RunLease, fn: () => T): T {
  return leaseStorage.run(lease, fn)
}

/** Whether the queue job this code runs under has lost its lease. */
export function currentLeaseLost(): boolean {
  return leaseStorage.getStore()?.lost === true
}

export const LEASE_LOST_ERROR = "Stopped: this worker lost the queue job's lease; another worker continues the run"

/** Thrown between steps once the lease is lost: the run is left as it is for the worker that took it over. */
export class LeaseLostError extends Error {
  constructor() {
    super(LEASE_LOST_ERROR)
    this.name = "LeaseLostError"
  }
}
