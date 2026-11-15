// Chart labels for Lock: processes that call updateState on one session state file, as the repo owner reads it.
// A function over 0..2 (the lock levels) is an object here; a function over the processes reads from 1.
export const readerActions = ["Kill", "Sleep", "Freeze", "Thaw"]; // what happens to the processes; all other steps are their own syscalls

const procs = v => v.alive.map((_, i) => i + 1);
const holders = v => procs(v).filter(i => v.alive[i] && ["read", "put"].includes(v.pc[i][0]));
const lost = v => v.wrote.some(i => !v.state.includes(i));
const NAME = ["the lock file", ".break", ".break.break"];

export function state(v) {
	const h = holders(v), f = v.file[0];
	const breaking = procs(v).some(i => v.alive[i] && ["reread", "recheck", "rm"].includes(v.pc[i][0])) ? ", a waiter holds .break" : "";
	let lock;
	if (h.length > 1) lock = "Two processes hold the lock";
	else if (h.length === 1) lock = f.tok === v.tok[h[0]][0] ? "One process holds the lock" + breaking : f.tok === 0 ? "One process holds the lock, its lock file is gone" : "One process holds the lock, the lock file is of another process";
	else if (f.tok === 0) lock = "No lock file";
	else if (!v.alive[f.pid]) lock = "Lock file of a killed process" + breaking;
	else lock = (v.frozen[f.pid] ? "Lock file of a frozen process" : f.written ? "A process releases the lock" : "A process takes the lock") + breaking;
	return lock + (lost(v) ? ", an update is lost" : "");
}

export function group(v) {
	if (holders(v).length > 1 || lost(v)) return "The lock failed";
	return v.kills + v.sleeps + v.freezes ? "After a kill, a sleep or a freeze" : "Every process runs";
}

// The process that took the step: its place in the lock call changed, or it was killed, frozen or continued.
const mover = (before, after) => procs(before).find(i => JSON.stringify(before.pc[i]) !== JSON.stringify(after.pc[i]) || before.alive[i] !== after.alive[i] || before.frozen[i] !== after.frozen[i]);
export function step(action, before, after) {
	const i = mover(before, after), p = `process ${i}`, k = i ? before.lvl[i] : 0, f = NAME[k], up = NAME[k + 1];
	switch (action) {
		case "Open": return after.pc[i][k] === "write" ? `${p} creates ${f}` : `${p} finds ${f} there`;
		case "Write": return `${p} writes its pid and token into ${k ? f : "its lock file"}` + (k ? "" : " and has the lock");
		case "ReadOwner": return `${p} reads the owner of ${f}`;
		case "Stat": return after.lvl[i] > k ? `${p} finds ${f} abandoned` : after.pc[i][0] === "busy" ? `${p} finds ${f} in use and gives up` : `${p} finds ${f} in use and waits`;
		case "Reread": return `${p} holds ${up} and reads the owner of ${f} again`;
		case "Recheck": return after.pc[i][k] === "rm" ? `${p} finds ${f} still abandoned` : `${p} finds ${f} changed and keeps it`;
		case "Remove": return `${p} removes ${f}`;
		case "Unbreak": return `${p} reads the owner of ${up}`;
		case "Unlink": return after.file[k + 1].tok === before.file[k + 1].tok ? `${p} keeps ${up}, which is not its own` : `${p} removes its ${up}`;
		case "ReadState": return `${p} reads the session state`;
		case "WriteState": return `${p} writes the session state with its update`;
		case "Release": return `${p} reads the owner of the lock file to release it`;
		case "Drop": return after.file[0].tok === before.file[0].tok ? `${p} keeps the lock file, which is not its own` : `${p} removes its lock file`;
		case "Touch": return "a holder touches the lock file";
		case "Kill": return `a signal ends ${p}`;
		case "Freeze": return `${p} stops for over 60 s`;
		case "Thaw": return `${p} continues`;
		case "Sleep": return "the system sleeps for over 60 s";
		case "Age": return `over 60 s pass with no touch of ${NAME[[0, 1, 2].find(l => before.file[l].old !== after.file[l].old)]}`;
	}
	return action;
}
