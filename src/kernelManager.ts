/* +++
ET.TypeScriptFile('🍃-e2dc3095ab47e6a8f8ae',
  tag_=[],
  created=Time('2026-03-09 14:15:07 +0800')
)
+++ */

import * as readline from 'readline';
import { spawn, ChildProcess } from 'child_process';
import { empty, step, Effect, Event, Outcome, Request, Session } from './kernelSession';

export interface SideEffect {
    what: string;      // e.g., 'stdout', 'stderr', 'file_write', etc.
    content: string;   // The content of the side effect
    figure_index?: number; // Index into figures; uploads may succeed only partially
}

export interface FigureData {
    mime: string;   // e.g., 'image/png'
    data: string;   // base64-encoded image data
    theme?: 'light' | 'dark'; // Requested appearance; explicit author styling takes precedence
}

export interface CellResult {
    cell_id: string;
    status: 'ok' | 'error';
    result: string | null;
    stdout: string;
    stderr: string;
    side_effects: SideEffect[];
    figures: FigureData[];
    error: {
        type: string;
        message: string;
        traceback: string;
    } | null;
}

const GRACE_MS = 3000;   // for exit hooks, before a stopping kernel is killed

/**
 * Owns the Python process and performs what kernelSession decides.
 */
export class KernelManager {
    session: Session = empty;
    private child: ChildProcess | null = null;
    private ended: Promise<void> = Promise.resolve();   // the current process is gone
    private lastId = 0;
    private waiting = new Map<number, (outcome: Outcome) => void>();

    constructor(
        private script: string,
        private log: (text: string) => void,
        private onChange: (session: Session) => void
    ) {}

    execute(pythonPath: string, request: Request): Promise<Outcome> {
        const id = ++this.lastId;
        return new Promise(resolve => {
            this.waiting.set(id, resolve);
            this.dispatch({ type: 'submit', job: { id, pythonPath, request } });
        });
    }

    interrupt(): void {
        this.dispatch({ type: 'interrupt' });
    }

    /** Settles every cell now; the promise resolves when Python has exited. */
    stop(reason: string): Promise<void> {
        this.dispatch({ type: 'stop', reason });
        return this.ended;
    }

    private dispatch(event: Event): void {
        const [next, effects] = step(this.session, event);
        this.session = next;                                 // state first, then effects
        for (const effect of effects) { this.perform(effect); }  // never dispatches directly
        this.onChange(this.session);
    }

    private perform(effect: Effect): void {
        switch (effect.type) {
            case 'spawn':
                return this.spawn(effect.gen, effect.pythonPath);
            case 'send': {
                const { id, request } = effect.job;
                this.child?.stdin?.write(JSON.stringify({ cell_id: String(id), ...request }) + '\n');
                return;
            }
            case 'signal':
                return signalGroup(this.child, 'SIGINT');
            case 'terminate': {
                const child = this.child;
                child?.stdin?.end();             // an idle kernel runs its exit hooks and leaves
                signalGroup(child, 'SIGINT');    // a busy one ends its cell first
                setTimeout(() => {
                    if (child?.exitCode === null && child.signalCode === null) { signalGroup(child, 'SIGKILL'); }
                }, GRACE_MS).unref();
                return;
            }
            case 'settle':
                this.waiting.get(effect.id)?.(effect.outcome);
                this.waiting.delete(effect.id);
        }
    }

    private spawn(gen: number, pythonPath: string): void {
        this.log(`Starting ${pythonPath} ${this.script}`);
        let ended = () => {};
        this.ended = new Promise(resolve => { ended = resolve; });
        const exited = (reason: string) => {
            this.log(reason);
            this.dispatch({ type: 'exited', gen, reason });
            ended();
        };

        let child: ChildProcess;
        try {
            child = spawn(pythonPath, ['-u', this.script], {
                env: { ...process.env, MPLBACKEND: 'Agg' },
                detached: process.platform !== 'win32',      // its own process group, see signalGroup
            });
        } catch (error) {
            this.child = null;
            queueMicrotask(() => exited(`Cannot start Python "${pythonPath}": ${(error as Error).message}`));
            return;
        }
        this.child = child;

        child.on('error', error => {
            if (child.pid === undefined) { exited(`Cannot start Python "${pythonPath}": ${error.message}`); }
            else { this.log(error.message); }
        });
        child.stdin!.on('error', error => this.log(error.message));
        child.stderr!.setEncoding('utf8').on('data', text => this.log(text));

        const lines = readline.createInterface({ input: child.stdout! });
        lines.on('line', line => {
            const reply = parseReply(line);
            if (reply) { this.dispatch({ type: 'reply', gen, ...reply }); }
            else { this.log(line); }
        });
        const outputEnded = new Promise<void>(resolve => lines.once('close', resolve));
        child.on('exit', async (code, signal) => {
            signalGroup(child, 'SIGKILL');                   // subprocesses that cells left behind
            await Promise.race([outputEnded, new Promise(resolve => setTimeout(resolve, 1000))]);
            exited(`Python exited with ${signal ?? `code ${code}`}`);
        });
    }
}

function parseReply(line: string): { id: number; result: CellResult } | null {
    try {
        const result = JSON.parse(line);
        return { id: Number(result.cell_id), result };
    } catch {
        return null;
    }
}

/** Reaches subprocesses of the cell too. Node cannot send a usable SIGINT on Windows. */
function signalGroup(child: ChildProcess | null, signal: 'SIGINT' | 'SIGKILL'): void {
    if (!child?.pid) { return; }
    try {
        if (process.platform !== 'win32') { process.kill(-child.pid, signal); }
        else if (signal === 'SIGKILL') { child.kill(); }
    } catch {
        // already gone
    }
}
