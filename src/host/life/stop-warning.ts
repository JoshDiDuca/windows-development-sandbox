import type { StopCause, StopKind } from './stop-events.js';
import type { Life } from './life-record.js';

const ADVICE: Record<StopKind, string> = {
  updates:
    'Before leaving agents overnight, restart for pending updates first or pause them (Settings > Windows Update > Pause updates).',
  restart: 'If that was not you, check Settings > Windows Update and Event Viewer > Windows Logs > System.',
  crash:
    'sandbox logs --crash prints what Windows logged and how much memory this PC had; Event Viewer > Windows Logs > System has the rest. A laptop also needs to stay plugged in.',
  sleep:
    'sandbox.keepAwake keeps this PC awake while a sandbox runs (closing a laptop lid still sleeps it). Check it is on, and that sleep is not forced by a policy.',
  sandboxCrash:
    'C:\\AgentData\\logs\\memory-*.log shows what used memory just before. Fewer builds at once inside the sandbox (e.g. cargo build.jobs) makes it less likely.',
  gpu: 'The graphics driver reset while the sandbox used the GPU (vGPU). Turn vGPU off (sandbox config set sandbox.vGpu false) or lower the GPU load, and keep heavy builds and a GPU game apart.',
  hyperv:
    'Hyper-V, which runs the sandbox, reported an error. Closing other virtual machines, updating the graphics driver, or turning vGPU off usually helps; sandbox logs --crash has the events.',
  vanished:
    'If you did not close its window, this is the known pattern of heavy builds plus a GPU game with vGPU on: turn vGPU off or run fewer builds at once. sandbox logs --crash says what it was doing in its last seconds.',
  closed: 'Nothing to fix: it was closed on this PC.',
  hung: 'Heavy writes through the shared folders can stall the sandbox. sandbox logs --crash has its last memory lines and what it was doing.',
  memory:
    'Give the sandbox less RAM (sandbox.maxMemoryMb, sandbox.reserveHostMb) or run fewer builds at once inside it.',
};

const when = (iso: string): string =>
  new Date(iso).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });

/** What to tell about a sandbox that ended without anyone closing it (null: it was closed normally). */
export function stopWarning(
  life: Life,
  find: (since: string) => StopCause | null,
  crashReport: () => string | null = () => null,
): string | null {
  if (life.ended && (!life.ended.cause || life.ended.cause.kind === 'closed')) return null;
  const cause = life.ended ? life.ended.cause : find(life.lastSeen);
  const what = cause
    ? cause.text + ' at ' + when(cause.at) + '. ' + ADVICE[cause.kind]
    : 'this PC stopped (Windows logged no reason). ' + ADVICE.crash;
  const report = crashReport();
  return (
    'The last sandbox did not close normally: it was last seen running at ' +
    when(life.lastSeen) +
    ', and ' +
    what +
    ' Agent conversations are kept: /resume in Claude picks one up.' +
    (report ? ' Crash report: ' + report : '')
  );
}
