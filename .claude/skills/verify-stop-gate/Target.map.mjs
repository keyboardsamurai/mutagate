// Chart labels for Target: one or two Targets in a Claude Code or Copilot session, as the repo owner reads it.
export const readerActions = ["WriteTest", "EditTarget", "OutsideEdit", "StartStop", "DrainChecks"];

// TLC represents a function on 1..n as a sequence. Some trace readers use keyed objects.
const at = (field, i) => Array.isArray(field) ? field[i - 1] : field[i];
const local = (v, i) => ({ ...v, ...Object.fromEntries(
  ["target", "content", "run", "result", "lock", "judged"].map(k => [k, at(v[k], i)])) });

const usable = v => v.target.registered && v.result.status !== "none" &&
	v.target.resultGeneration === v.target.generation && v.target.fingerprint === v.content;
const kind = v => !usable(v) ? "pending" : v.result.status === "error" && v.result.attempts < 2 ? "retry" : v.result.status;

function agent(v) {
	if (v.gate.phase !== "idle") return "Stop hook runs";
	if (v.stop === "warned" && v.judged.kind === "below" && v.target.belowBlocks === 0 && !v.judged.limited) return "Agent stopped with a warning, and the low score never blocked";
	return { working: "Agent works", blocked: "Agent works", warned: "Agent stopped with a warning", allowed: "Agent stopped, no message" }[v.stop];
}
function targetLabel(v) {
	if (!v.target.registered) return "No test yet";
	const k = kind(v), flight = v.lock !== "free" ? ", run in flight" : "";
	const wrong = usable(v) && v.result.ranOn !== v.content ? " (measured on other file contents)" : "";
	const name = { pending: "Result pending", pass: "Passed", below: "Below threshold", retry: "Error, one retry left", error: "Error, final" }[k];
	return name + wrong + (k === "pending" ? flight : "");
}
export function state(v) {
	const targets = Object.keys(v.target).map((_, n) => local(v, n + 1));
  return `${agent(targets[v.cur - 1])}: ${targets.map(targetLabel).join(" / ")}`;
}
export const regionNames = ["Agent", "Target"];

export function group(v) {
	if (v.gate.phase !== "idle") return "Stop hook runs";
	if (v.stop === "allowed" || v.stop === "warned") return "Agent stopped";
	return "Agent works";
}

const told = (before, after) => after.gate.phase === "wait" ? "moves to the next Target" : after.stop === "blocked" ? "blocks the agent" : after.stop === "allowed" ? "lets the agent stop with no message" : "lets the agent stop with a warning";
const outcome = r => r.status === "error" ? `an error (${r.agentCaused ? "tests fail" : "infrastructure"}, attempt ${r.attempts})` : r.status === "pass" ? "a pass" : "a score below the threshold";
export function step(action, before, after) {
	const match = action.match(/^([A-Za-z]+)(?:\((\d+)[^)]*\))?$/);
  action = match?.[1] ?? action;
  const index = Number(match?.[2]) || (action.startsWith("Gate") ? before.cur : Object.keys(before.target).map((_, n) => n + 1).find(i =>
    ["target", "content", "result", "run", "queued"].some(k => JSON.stringify(at(before[k], i)) !== JSON.stringify(at(after[k], i)))) ?? before.cur);
  before = local(before, index);
  after = local(after, index);
  switch (action) {
		case "WriteTest": return before.target.registered ? "the agent edits the test" : "the agent writes a test";
		case "EditTarget": return "the agent edits the target";
		case "OutsideEdit": return "the files change with no hook call";
		case "StartStop": case "AskStop": return "the agent tries to stop";
		case "HandlerQueues": return "the handler checks its run under the session lock before updating the outbox";
    case "DrainChecks": return "the root tool hook takes the outbox snapshot and fingerprints its Targets";
    case "DrainSends": return "the root tool hook checks the current Result under the state lock";
    case "CliStarts": return "the CLI starts a run";
    case "WorkerWakes": return "the scheduled worker checks for a pending Target";
    case "Watchdog": return "the watchdog allows Stop with a warning";
    case "RunnerMeasures": return "the runner reads the files";
		case "RunStartsOver": return "the run finds changed files, publishes nothing and starts over";
		case "HandlerStarts": return "the background run starts";
		case "HandlerSkips": return "the background handler finds a result and ends";
		case "HandlerGivesUp": return "the background run finds changed files and publishes nothing";
		case "BackgroundPublish": case "HandlerPublishes": return `the background run publishes ${outcome(after.result)}`;
		case "GateWaitEnds": return `the wait for the run in flight ends, and the gate ${told(before, after)}`;
		case "GateSeesResult": return `the gate finds the result and ${told(before, after)}`;
		case "GateStartsRun": return "the gate runs the target in the hook";
		case "GateOutOfTime": return `the gate has no time for a run and ${told(before, after)}`;
		case "GateStopsTrying": return `the gate made two runs and ${told(before, after)}`;
		case "GateFindsBusy": return `another run holds the target, and the gate ${told(before, after)}`;
		case "GateRunGivesUp": return after.gate.phase === "idle" ? `the gate's run finds changed files twice, and the gate ${told(before, after)}` : "the gate's run finds changed files twice";
		case "GateRunClipped": return `the gate deadline kills the run, and the gate ${told(before, after)}`;
		case "GateRunPublishes": return after.gate.phase === "idle" ? `the gate's run publishes ${outcome(after.result)}, and the gate ${told(before, after)}` : `the gate's run publishes ${outcome(after.result)}`;
	}
	return action;
}

export function cause(v, facts, invariant) {
  if (invariant.startsWith("GoalNever")) return null;
  return ({
    BelowBlocksBeforeStop: "the gate warned on a low score before that Target had a below-threshold block",
    StreakBounded: "the number of consecutive blocks exceeds the Copilot limit",
    DrainSendsNoReplacedReport: "the outbox delivered a report after its run or generation changed",
    SilentStopMeansPassOnTheseFiles: "the gate allowed a silent stop without a current pass for every Target",
    UsableResultIsOfTheseFiles: "a usable Result measured other bytes",
    BlocksAreBounded: "the number of claims for a Target exceeds its cap",
  })[invariant];
}
