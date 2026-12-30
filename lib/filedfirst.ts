/**
 * A second proof of a problem or step (owner's rule, 24 Dec 2026): it is worth the full points when its pull request was
 * filed before the first proof's, otherwise 0. Pure decisions, no database: app/api/verdict/route.ts gives them the
 * problem's accepted credits and records what they answer.
 *
 * Why the site decides it: oma_verdict2 keeps one row per link and pays every one of them. The callers were meant to say
 * "modified" for a proof that replaced another; a [batch] pull request says "added" for a file that was new when the pull
 * request was made, even when main got another proof of it while it waited (tools/batch_pr.sh reads the pull request's own
 * changes, not its landing). Sending "modified" there instead would record every such proof as a shorter version, also
 * the ones filed first, which the rule pays in full.
 *
 * OMA_SECOND_PROOF: "1" applies the rule. "log" only writes one line per second proof (event "second_proof": what the rule
 * would do), pays as before, and its reads can neither fail a credit nor pause the desk. Anything else: nothing is read.
 */

/** An 'accepted' or 'rejected' event of the desk: detail is the credit's link, or "closed by reduction <id>". */
export type CreditEvent = { detail: string | null; created_at: string };
/** The credit being recorded: its link, when it was filed (opened, or received by the site) and when it reached main. */
export type Incoming = { url: string; openedAt: string | null; mergedAt: number | null };
/** "pay": as usual. "recorded": this credit is there already. "direct": another proof was filed first and paid.
 * "closure": a reduction had closed the problem before this one was filed. */
export type Decision = { is: "pay" | "recorded" | "direct" | "closure"; earlier: string | null };

export const secondProofMode = (v = process.env.OMA_SECOND_PROOF): "off" | "log" | "on" => v === "1" ? "on" : v === "log" ? "log" : "off";

type Link = { pr: number } | { seq: number } | { closure: true } | null;
export function creditLink(detail: string | null): Link {
  const s = detail ?? "";
  if (s.startsWith("closed by reduction ") || s.endsWith("#closed")) return { closure: true };
  const pr = s.match(/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)(?:#|$)/)?.[1];
  if (pr) return { pr: Number(pr) };
  const seq = s.match(/^https?:\/\/[^/]+\/r\/(\d+)(?:#|$)/)?.[1];
  return seq ? { seq: Number(seq) } : null;
}
const time = (s: string | null | undefined) => { const t = Date.parse(s ?? ""); return Number.isFinite(t) ? t : null; };
/** The same file of the same pull request: its link may have been written with or without "#<path>", or before the repository moved. */
const samePull = (a: Link, b: Link) => !!a && !!b && "pr" in a && "pr" in b && a.pr === b.pr;

/**
 * The accepted credit that leaves this one no points: "direct" (another proof), "closure" (its reduction closed it), or
 * null (pay as usual). Only a credit already recorded when this file reached main counts: a proof that landed first and
 * is credited late is not a second one. When a time is not known (which was filed first, when this file landed), the
 * answer is null: a proof is never refused its points on a guess. `receivedAt` gives the time the site received a
 * receipt; it is asked about one receipt at most, the first: receipts are numbered in the order received.
 */
export async function paidBefore(
  mine: Incoming, accepted: CreditEvent[], receivedAt: (seq: number) => Promise<string | null>,
): Promise<{ by: "direct" | "closure"; event: CreditEvent } | null> {
  const me = creditLink(mine.url), filed = time(mine.openedAt), landed = mine.mergedAt;
  if (!me || "closure" in me || landed === null) return null;
  let closure: CreditEvent | null = null, receipt: { seq: number; event: CreditEvent } | null = null;
  for (const event of accepted) {
    const at = time(event.created_at), it = creditLink(event.detail);
    if (event.detail === mine.url || !it || samePull(it, me) || at === null || at > landed) continue;
    if ("closure" in it) {
      if (filed !== null && at <= filed) closure = event;
    } else if ("pr" in it) {
      // (a pull request first, then a receipt: a receipt says "added" only when main had no proof at its landing)
      if ("pr" in me && it.pr < me.pr) return { by: "direct", event };
    } else if ("seq" in me) {
      if (it.seq < me.seq) return { by: "direct", event };
    } else if (!receipt || it.seq < receipt.seq) receipt = { seq: it.seq, event };
  }
  if (receipt && filed !== null) {   // a receipt first, then a pull request
    const got = time(await receivedAt(receipt.seq));
    if (got !== null && got <= filed) return { by: "direct", event: receipt.event };
  }
  return closure && { by: "closure", event: closure };
}

/** The accepted events less those withdrawn since: a later 'rejected' event of the same link. (A closure's row has the
 * link "<pull request>#closed", its accepted event the reduction's id: any closure of the problem withdrawn since counts.) */
export const standing = (accepted: CreditEvent[], rejected: CreditEvent[]) => accepted.filter((a) => {
  const link = creditLink(a.detail), closure = !!link && "closure" in link;
  return !rejected.some((r) => (time(r.created_at) ?? 0) >= (time(a.created_at) ?? 0) &&
    (r.detail === a.detail || (closure && !!r.detail?.endsWith("#closed"))));
});

/** What the rule says of this credit. `events` reads the problem's events (it throws when the desk cannot answer). */
export async function secondProof(
  mine: Incoming, events: (kind: "accepted" | "rejected") => Promise<CreditEvent[]>, receivedAt: (seq: number) => Promise<string | null>,
): Promise<Decision> {
  const read = async (kind: "accepted" | "rejected") => {
    const rows = await events(kind);
    if (!Array.isArray(rows)) throw new Error("credit events: not a list");   // never read as "no earlier proof"
    return rows;
  };
  const me = creditLink(mine.url), accepted = await read("accepted");
  const other = (e: CreditEvent) => e.detail !== mine.url && samePull(creditLink(e.detail), me);
  // (the usual case: one read)
  if (!accepted.some(other) && !await paidBefore(mine, accepted, receivedAt)) {
    return { is: "pay", earlier: accepted.find((e) => e.detail !== mine.url)?.detail ?? null };
  }
  const now = standing(accepted, await read("rejected"));
  const twin = now.find(other);
  if (twin) return { is: "recorded", earlier: twin.detail };
  const second = await paidBefore(mine, now, receivedAt);
  if (!second) return { is: "pay", earlier: null };
  if (now.some((e) => e.detail === mine.url)) return { is: "recorded", earlier: second.event.detail };
  // (its own credit was withdrawn and is sent again: as before this rule, its row keeps what it had)
  if (accepted.some((e) => e.detail === mine.url)) return { is: "pay", earlier: second.event.detail };
  return { is: second.by, earlier: second.event.detail };
}
