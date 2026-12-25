// Model of how one contact's messages survive errors, quitting and crashes. `npm run test:models` tries every order of the exported actions and fails when a
// rule at the bottom breaks. Each action is the code between two awaits of Application.receive/dispatch, Bridge.forward and RoutingState.load: when those
// change, change this file with them. Bounds: two messages and one restart. A WhatsApp outage is not part of it.
type M = "m1" | "m2";
type Stage = "none" | "waiting" | "queued" | "claimed" | "submitting" | "submitted" | "replied" | "gone";
type Journal = "none" | "working" | "submitting" | "interrupted" | "done" | "failed";
type Outcome = "open" | "answered" | "contactTold" | "ownerTold";

let proc: "up" | "closing" | "down" = "up";
let restarted = false;
// In memory.
let stage: { m1: Stage; m2: Stage } = { m1: "none", m2: "none" };
// On disk.
let route: "enabled" | "pausedByError" = "enabled";
let pending = { m1: false, m2: false };
let journal: { m1: Journal; m2: Journal } = { m1: "none", m2: "none" };
// What the rules look at.
let arrived = { m1: false, m2: false };
let outcome: { m1: Outcome; m2: Outcome } = { m1: "open", m2: "open" };
let submits = { m1: 0, m2: 0 };

const other = (m: M): M => (m === "m1" ? "m2" : "m1");
const inBridge = (m: M) => stage[m] !== "none" && stage[m] !== "waiting" && stage[m] !== "gone";
const delivering = (m: M) => inBridge(m) && stage[m] !== "queued";
const finish = (m: M, status: "done" | "failed") => { journal[m] = status; pending[m] = false; stage[m] = "gone"; };

/** Application.receive: saved on arrival, also while closing and while an error keeps the contact paused. */
export const arrive = (m: M) => {
  if (proc === "down" || arrived[m] || (m === "m2" && !arrived.m1)) return;
  arrived[m] = true;
  pending[m] = true;
  stage[m] = "waiting";
};
/** Application.dispatch, once the contact's earlier deliveries are done. */
export const dispatch = (m: M) => {
  if (proc === "down" || stage[m] !== "waiting" || inBridge(other(m))) return;
  stage[m] = proc === "up" && route === "enabled" ? "queued" : "gone";
};
/** Bridge.forward up to the claim. */
export const claim = (m: M) => {
  if (proc === "down" || stage[m] !== "queued" || delivering(other(m))) return;
  if (proc !== "up" || route !== "enabled") { stage[m] = "gone"; return; }
  stage[m] = "claimed";
  journal[m] = "working";
};
export const markSubmitting = (m: M) => {
  if (proc === "down" || stage[m] !== "claimed") return;
  stage[m] = "submitting";
  journal[m] = "submitting";
};
export const submit = (m: M) => {
  if (proc === "down" || stage[m] !== "submitting") return;
  stage[m] = "submitted";
  submits[m] += 1;
};
export const replyReady = (m: M) => {
  if (proc === "down" || stage[m] !== "submitted") return;
  stage[m] = "replied";
};
/** Also while closing: Bridge.drain lets the delivery in progress finish. */
export const sendReply = (m: M) => {
  if (proc === "down" || stage[m] !== "replied") return;
  outcome[m] = "answered";
  finish(m, "done");
};
export const failBeforeAccept = (m: M) => {
  if (proc === "down" || (stage[m] !== "claimed" && stage[m] !== "submitting")) return;
  outcome[m] = "ownerTold";
  finish(m, "failed");
  route = "pausedByError";
};
export const failAfterAccept = (m: M) => {
  if (proc === "down" || (stage[m] !== "submitted" && stage[m] !== "replied")) return;
  outcome[m] = "contactTold";
  finish(m, "failed");
};
/** Bridge.replay. */
const replay = (m: M) => { if (pending[m] && stage[m] === "gone") stage[m] = "queued"; };
export const enable = () => {
  if (proc !== "up" || route === "enabled") return;
  route = "enabled";
  replay("m1");
  replay("m2");
};
export const reportInterrupted = (m: M) => {
  if (proc !== "up" || route !== "enabled" || journal[m] !== "interrupted") return;
  outcome[m] = "contactTold";
  journal[m] = "failed";
};
export const quit = () => { if (proc === "up" && !restarted) proc = "closing"; };
export const exit = () => {
  if (proc !== "closing" || inBridge("m1") || inBridge("m2") || stage.m1 === "waiting" || stage.m2 === "waiting") return;
  proc = "down";
};
export const crash = () => {
  if (proc === "down" || restarted) return;
  proc = "down";
  stage = { m1: stage.m1 === "none" ? "none" : "gone", m2: stage.m2 === "none" ? "none" : "gone" };
};
/** RoutingState.load. */
const recover = (m: M) => {
  if (journal[m] === "working") journal[m] = "none";
  if (journal[m] === "submitting") { journal[m] = "interrupted"; pending[m] = false; }
};
export const restart = () => {
  if (proc !== "down" || restarted) return;
  recover("m1");
  recover("m2");
  proc = "up";
  restarted = true;
  if (route === "enabled") { replay("m1"); replay("m2"); }
};

const accounted = (m: M) => !arrived[m] || outcome[m] !== "open" || pending[m] || journal[m] === "interrupted" || journal[m] === "submitting";
/** Every message is answered, reported to someone, or still on disk to be dealt with. */
export const noSilentLoss = () => accounted("m1") && accounted("m2");
/** The assistant never receives one message twice. */
export const noDoubleSubmit = () => submits.m1 <= 1 && submits.m2 <= 1;
