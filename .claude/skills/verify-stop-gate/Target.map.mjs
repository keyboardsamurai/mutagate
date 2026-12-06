// Chart labels for Target: one or two Targets in a Claude Code, adapted or Copilot session, as the repo owner reads it.
export const readerActions = ["WriteTest", "ShellWriteTest", "EditTarget", "OtherWrite", "OutsideEdit", "StartStop", "DrainChecks"];

// TLC represents a function on 1..n as a sequence. Some trace readers use keyed objects.
const at = (field, i) => Array.isArray(field) ? field[i - 1] : field[i];
const local = (v, i) => ({ ...v, ...Object.fromEntries(
  ["target", "test", "content", "worker", "run", "result", "lock", "judged", "queued"].map(k => [k, at(v[k], i)])) });

const usable = v => v.target.registered && v.result.status !== "none" &&
	v.target.resultGeneration === v.target.generation && v.target.fingerprint === v.content;
const kind = v => !usable(v) ? "pending" : v.result.status === "error" && v.result.attempts < 2 ? "retry" : v.result.status;

function agent(v) {
	if (v.gate.phase !== "idle") return "Stop hook runs";
	if (v.stop === "warned" && v.judged.kind === "below" && v.target.belowBlocks === 0 && !v.judged.limited) return "Agent stopped with a warning, and the low score never blocked";
	return { working: "Agent works", blocked: "Agent works", warned: "Agent stopped with a warning", allowed: "Agent stopped, no message" }[v.stop];
}
function targetLabel(v) {
	if (!v.target.registered) return v.test === -1 ? "No test yet" : "Test with no Registration";
	const k = kind(v), flight = v.lock !== "free" ? ", run in flight" : "";
	const wrong = usable(v) && v.result.ranOn !== v.content ? " (measured on other file contents)" : "";
	const name = { pending: "Result pending", pass: "Passed", below: "Below threshold", retry: "Error, one retry left", error: "Error, final" }[k];
	return name + wrong + (k === "pending" ? flight : "");
}
const locals = v => Object.keys(v.target).map((_, n) => local(v, n + 1));
export function state(v) {
	const targets = locals(v);
  return `${agent(targets[v.cur - 1])}: ${targets.map(targetLabel).join(" / ")}`;
}
export const regionNames = ["Agent", "Target"];

export function group(v) {
	if (v.gate.phase !== "idle") return "Stop hook runs";
	if (v.stop === "allowed" || v.stop === "warned") return "Agent stopped";
	return "Agent works";
}

const told = (before, after) => {
  if (after.gate.phase === "wait") return after.acc === "recheck" ? "checks the earlier passing Target again" : "moves to the next Target";
  return after.stop === "blocked" ? "blocks the agent" : after.stop === "allowed" ? "lets the agent stop with no message" : "lets the agent stop with a warning";
};
const outcome = r => r.status === "error" ? `an error (${r.agentCaused ? "tests fail" : "infrastructure"}, attempt ${r.attempts})` : r.status === "pass" ? "a pass" : "a score below the threshold";
export function step(action, before, after) {
	const match = action.match(/^([A-Za-z]+)(?:\((\d+)[^)]*\))?$/);
  action = match?.[1] ?? action;
  // A hooked edit changes one input but can clear both marks (mutagate.mjs#recordWrite:"delete t.found").
  const fields = ["WriteTest", "EditTarget", "OutsideEdit", "ShellWriteTest"].includes(action) ? ["content"]
    : ["target", "test", "result", "run", "worker", "queued"];
  const index = Number(match?.[2]) || (action.startsWith("Gate") ? before.cur : Object.keys(before.target).map((_, n) => n + 1).find(i =>
    fields.some(k => JSON.stringify(at(before[k], i)) !== JSON.stringify(at(after[k], i)))) ?? before.cur);
  before = local(before, index);
  after = local(after, index);
  switch (action) {
		case "WriteTest": return before.target.registered ? "the agent edits the test" : "the agent writes a test";
		case "EditTarget": return "the agent edits the target";
		case "OutsideEdit": return "the files change with no hook call";
		case "ShellWriteTest": return "a shell command writes an unregistered test";
		case "OtherWrite": return "the agent writes a file outside all Target inputs";
		case "StartStop": case "AskStop":
      if (before.base.at === "none" && after.base.at === "stop") return "Stop records the missing Session base and skips discovery";
      if (!before.target.registered && after.target.registered) return "Stop registers the changed shell test with a found mark";
      return after.stop === "allowed" ? "Stop finds no Target and allows silently" : "the agent tries to stop";
		case "WakeClaims": return after.target.allBlocks > before.target.allBlocks ? "the async report claims a gate block" : "the async report stays context at the block cap";
		case "HandlerQueues": return "the handler checks its run under the session lock before updating the outbox";
    case "DrainChecks": return "the root tool hook takes the outbox snapshot and fingerprints its Targets";
    case "DrainSends": return "the root tool hook checks the current Result under the state lock";
    case "CliStarts": return "the CLI starts a run";
    case "WorkerWakes": return "the ordinary Copilot worker checks for a pending Target";
    case "WorkerStarts": return "the scheduled marked worker starts its run";
    case "WorkerQuits": return "the scheduled marked worker finds a Result or a cleared mark and exits";
    case "Watchdog": return "the watchdog allows Stop with a warning";
    case "RunnerMeasures": return "the runner reads the files";
		case "RunStartsOver": return before.run.by === "foundWorker" && !before.target.found
      ? "the marked worker starts another attempt after losing its mark"
      : "the run finds changed files, publishes nothing and starts over";
		case "HandlerStarts": return "the background run starts";
		case "HandlerSkips": return "the background handler finds a result and ends";
		case "HandlerGivesUp": return before.run.by === "foundWorker" && !before.target.found
      ? "the marked worker discards its measurement after a hooked write cleared the mark"
      : "the background run finds changed files and publishes nothing";
		case "BackgroundPublish": case "HandlerPublishes": return `the ${before.run.by === "foundWorker" ? "marked worker" : before.run.by} publishes ${outcome(after.result)}`;
		case "GateWaits": return "the gate waits for a running Target";
		case "GateWaitEnds": return `the wait for the run in flight ends, and the gate ${told(before, after)}`;
		case "GateSeesResult": return `the gate finds the result and ${told(before, after)}`;
		case "GateStartsRun": return "the gate runs the target in the hook";
		case "GateOutOfTime": return `the gate has no time for a run and ${told(before, after)}`;
		case "GateStopsTrying": return `the gate made two runs and ${told(before, after)}`;
		case "GateFindsBusy": return `another run holds the target, and the gate ${told(before, after)}`;
		case "GateRunGivesUp": return after.gate.phase === "idle" ? `the gate's run finds changed files twice, and the gate ${told(before, after)}` : "the gate's run finds changed files twice";
		case "GateRunClipped": return `the gate deadline kills the run, and the gate ${told(before, after)}`;
		case "GateRunPublishes": return after.gate.phase === "again" ? `the gate's run publishes ${outcome(after.result)}` : `the gate's run publishes ${outcome(after.result)}, and the gate ${told(before, after)}`;
	}
	return action;
}

export function cause(v, facts, invariant) {
  if (invariant.startsWith("GoalNever")) return null;
  if (invariant === "WorkerOnlyWithMark") {
    const targets = locals(v);
    if (targets.some(t => t.result.late)) return "the marked worker published after a hooked write cleared the mark";
    if (targets.some(t => !t.run.marked)) return "the marked worker started an attempt after the mark cleared";
    return "a hooked write queued its handler and left a found mark on the Target";
  }
  const missing = Object.keys(v.target).map((_, n) => n + 1).filter(i => !at(v.target, i).registered && at(v.test, i) !== -1);
  if (invariant.startsWith("SilentStop") && missing.length) {
    if (v.base.at === "never" || (v.base.at === "stop" && missing.every(i => at(v.test, i) === at(v.base.test, i)))) return "Stop allowed a shell test whose bytes the Session base could not distinguish (L1)";
    return v.base.at === "none" ? "Stop left the Session base missing and allowed the shell test"
      : "Stop missed a shell test whose bytes differ from the Session base";
  }
  return ({
    BelowBlocksBeforeStop: "the gate warned on a low score before that Target had a below-threshold block",
    StreakBounded: "the number of consecutive blocks exceeds the Copilot limit",
    DrainSendsNoReplacedReport: "the outbox delivered a report after its run or generation changed",
    SilentStopMeansPassOnTheseFiles: "the gate allowed a silent stop without a current pass for every Target",
    UsableResultIsOfTheseFiles: "a usable Result measured other bytes",
    BlocksAreBounded: "the number of gate blocks for a Target exceeds its cap",
    NoDroppedWakeClaim: "the gate spends a second claim and drops the held wake",
  })[invariant];
}
