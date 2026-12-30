import type { CellResult } from './kernelManager';

export interface Request { code: string; display: { theme: 'light' | 'dark' }; variables: Record<string, unknown> }
export interface Job { id: number; pythonPath: string; request: Request }

export interface Session {
    proc: { gen: number; pythonPath: string; stopping: boolean } | null;
    jobs: Job[];            // the first one is running, unless proc is stopping
    interrupted: boolean;   // the running cell has been sent an interrupt
}
export const empty: Session = { proc: null, jobs: [], interrupted: false };

export type Event =
    | { type: 'submit'; job: Job }
    | { type: 'reply'; gen: number; id: number; result: CellResult }
    | { type: 'exited'; gen: number; reason: string }
    | { type: 'interrupt' }
    | { type: 'stop'; reason: string };

export type Outcome = { ok: true; result: CellResult } | { ok: false; message: string };

export type Effect =
    | { type: 'spawn'; gen: number; pythonPath: string }
    | { type: 'send'; job: Job }
    | { type: 'signal' }
    | { type: 'terminate' }
    | { type: 'settle'; id: number; outcome: Outcome };

export type Step = [Session, Effect[]];

const fail = (jobs: Job[], message: string): Effect[] =>
    jobs.map(job => ({ type: 'settle', id: job.id, outcome: { ok: false, message } }));

/** End the process. A new one starts only after this one has exited. */
function terminate(s: Session): Step {
    if (!s.proc || s.proc.stopping) return [s, []];
    return [{ ...s, proc: { ...s.proc, stopping: true }, interrupted: false }, [{ type: 'terminate' }]];
}

/** Give the first job to Python. Called when no cell is running. */
function begin(s: Session): Step {
    const job = s.jobs[0];
    if (!job || s.proc?.stopping) return [s, []];
    if (!s.proc) {
        const proc = { gen: job.id, pythonPath: job.pythonPath, stopping: false };   // a job starts at most one process
        return [{ ...s, proc }, [{ type: 'spawn', gen: proc.gen, pythonPath: proc.pythonPath }, { type: 'send', job }]];
    }
    return s.proc.pythonPath === job.pythonPath ? [s, [{ type: 'send', job }]] : terminate(s);
}

export function step(s: Session, e: Event): Step {
    if ('gen' in e && e.gen !== s.proc?.gen) return [s, []];                 // from an old process
    switch (e.type) {
        case 'submit': {
            const next = { ...s, jobs: [...s.jobs, e.job] };
            return s.jobs.length ? [next, []] : begin(next);
        }
        case 'reply': {
            if (e.id !== s.jobs[0]?.id) return [s, []];                      // never give it to another cell
            const [next, effects] = begin({ ...s, jobs: s.jobs.slice(1), interrupted: false });
            return [next, [{ type: 'settle', id: e.id, outcome: { ok: true, result: e.result } }, ...effects]];
        }
        case 'exited':
            return s.proc!.stopping ? begin({ ...s, proc: null }) : [empty, fail(s.jobs, e.reason)];
        case 'interrupt': {
            const running = s.proc?.stopping ? [] : s.jobs.slice(0, 1);
            const signal: Effect[] = running.map(() => ({ type: 'signal' }));
            const cancelled = fail(s.jobs.slice(running.length), 'Not run: execution was interrupted');
            return [{ ...s, jobs: running, interrupted: running.length > 0 }, [...signal, ...cancelled]];
        }
        case 'stop': {
            const [next, effects] = terminate(s);
            return [{ ...next, jobs: [] }, [...effects, ...fail(s.jobs, e.reason)]];
        }
    }
}
