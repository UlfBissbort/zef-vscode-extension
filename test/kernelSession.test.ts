import assert from 'node:assert/strict';
import test from 'node:test';
import { empty, step, Effect, Event, Job, Session } from '../src/kernelSession';

const job = (id: number, pythonPath = 'a'): Job =>
    ({ id, pythonPath, request: { code: '', display: { theme: 'light' }, variables: {} } });
const reply = (gen: number, id: number): Event => ({ type: 'reply', gen, id, result: { cell_id: String(id) } as any });

/** What the outside world has seen so far. */
interface World {
    session: Session;
    submitted: number;
    live: number | null;                      // the running process
    started: number[];                        // every process there ever was
    sent: { gen: number; id: number }[];  // which process got which cell
    settled: number[];
}

function advance(world: World, event: Event): World {
    const [session, effects] = step(world.session, event);
    let { submitted, live, started, sent, settled } = world;
    if (event.type === 'submit') { submitted++; }
    if (event.type === 'exited' && event.gen === live) { live = null; }
    for (const effect of effects) {
        if (effect.type === 'spawn') {
            assert.equal(live, null, 'two processes at once');
            live = effect.gen;
            started = [...started, live];
        } else if (effect.type === 'settle') {
            assert(!settled.includes(effect.id), 'settled twice');
            if (effect.outcome.ok) { assert.equal(effect.outcome.result.cell_id, String(effect.id), 'result of another cell'); }
            settled = [...settled, effect.id];
        } else {
            if (live === null) { throw new Error(`${effect.type} without a process`); }
            if (effect.type === 'send') {
                assert(effect.job.id > (sent.at(-1)?.id ?? 0), 'sent twice or out of order');
                sent = [...sent, { gen: live, id: effect.job.id }];
            }
        }
    }
    const waiting = session.jobs.map(j => j.id);
    for (let id = 1; id <= submitted; id++) {
        assert(waiting.includes(id) !== settled.includes(id), `cell ${id} is lost`);
    }
    assert.equal(session.proc?.gen ?? null, live, 'the session knows the live process');
    if (waiting.length) {
        assert(live !== null, 'waiting without a process');
        if (!session.proc?.stopping) { assert.equal(sent.at(-1)?.id, waiting[0], 'the first cell is running'); }
    }
    return { session, submitted, live, started, sent, settled };
}

/** Everything that can happen next, including late events from processes that have gone. */
const possible = (world: World): Event[] => [
    ...['a', 'b'].map((path): Event => ({ type: 'submit', job: job(world.submitted + 1, path) })),
    ...world.sent.map(({ gen, id }) => reply(gen, id)),
    ...world.started.map((gen): Event => ({ type: 'exited', gen, reason: 'gone' })),
    { type: 'interrupt' },
    { type: 'stop', reason: 'stopped' },
];

test('every event sequence up to length 6 settles each cell once, in order, with its own result', () => {
    const explore = (world: World, trace: Event[]): void => {
        if (trace.length === 6) { return; }
        for (const event of possible(world)) {
            const path = [...trace, event];
            let next: World;
            try {
                next = advance(world, event);
            } catch (error) {
                throw new Error(`${(error as Error).message} after ${JSON.stringify(path)}`);
            }
            explore(next, path);
        }
    };
    explore({ session: empty, submitted: 0, live: null, started: [], sent: [], settled: [] }, []);
});

/** The last session, and the effects of the last event only. */
function run(events: Event[]): [Session, Effect[]] {
    return events.reduce<[Session, Effect[]]>(([session], event) => step(session, event), [empty, []]);
}
const submit = (id: number, path?: string): Event => ({ type: 'submit', job: job(id, path) });
const failed = (id: number, message: string): Effect => ({ type: 'settle', id, outcome: { ok: false, message } });

test('interrupt signals the running cell and cancels the others', () => {
    const [session, effects] = run([submit(1), submit(2), submit(3), { type: 'interrupt' }]);
    assert.deepEqual(effects, [
        { type: 'signal' },
        failed(2, 'Not run: execution was interrupted'),
        failed(3, 'Not run: execution was interrupted'),
    ]);
    assert.deepEqual(session.jobs, [job(1)]);
    assert.equal(session.interrupted, true);
});

test('stop settles every cell, and the next cell waits until the old process has gone', () => {
    const stopped: Event[] = [submit(1), submit(2), { type: 'stop', reason: 'Kernel was restarted' }];
    assert.deepEqual(run(stopped)[1],
        [{ type: 'terminate' }, failed(1, 'Kernel was restarted'), failed(2, 'Kernel was restarted')]);
    assert.deepEqual(run([...stopped, submit(3)])[1], []);
    assert.deepEqual(run([...stopped, submit(3), { type: 'exited', gen: 1, reason: '' }])[1],
        [{ type: 'spawn', gen: 3, pythonPath: 'a' }, { type: 'send', job: job(3) }]);
});

test('a cell for another Python waits for the queue, then replaces the process', () => {
    const events: Event[] = [submit(1), submit(2, 'b'), reply(1, 1)];
    assert.deepEqual(run(events)[1].at(-1), { type: 'terminate' });
    assert.deepEqual(run([...events, { type: 'exited', gen: 1, reason: '' }])[1],
        [{ type: 'spawn', gen: 2, pythonPath: 'b' }, { type: 'send', job: job(2, 'b') }]);
});
